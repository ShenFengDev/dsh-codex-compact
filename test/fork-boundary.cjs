const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyForkBoundary() {
  const anchor = process.env.DSH_INSTALL_DIR;
  assert.ok(anchor, 'Run with the installed Electron runtime and DSH_INSTALL_DIR.');
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [anchor] })).href);
  const [{ Context, Service }, sessionModule, projectionModule, meterModule, llm, basicModule,
    commandModule, agentModule, scopeModule, controllerModule, plugin] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-projection'),
    load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-compaction-basic'),
    load('@deepseek-ai/dsh-commands'),
    load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-scope'),
    load('@deepseek-ai/dsh-api-session-controller'),
    import(pathToFileURL(path.resolve(__dirname, '../index.js')).href),
  ]);
  const ctx = new Context();
  const provider = 'fork-boundary-fixture';
  const model = 'offline';
  const signal = new AbortController().signal;
  const requests = [];
  const summaries = [];
  const deliveries = new Map();
  const errors = new Map();
  let spliceDuringSummary = false;
  let source;
  let splice;
  let rpc;
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(__dirname, `.fork-boundary-unused-${randomUUID()}`);

  class FixtureAdapter extends llm.LlmAdapter {
    async *stream(options) {
      options.signal?.throwIfAborted();
      if (options.purpose === 'compaction') {
        summaries.push(structuredClone(options.messages));
        yield { type: 'text-delta', index: 0, text: 'FORK-BOUNDARY-CHECKPOINT: preserve the original request and continue the fixture.' };
      } else {
        const messages = structuredClone(options.messages);
        requests.push({ sessionId: options.sessionId, messages });
        if (messages.filter(message => message.role === 'assistant').length >= 100) {
          throw Object.assign(new Error('session_turn_limit_exceeded'), { code: 'session_turn_limit_exceeded' });
        }
        yield { type: 'text-delta', index: 0, text: 'Fixture continuation completed.' };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }

  class FixtureEngine extends basicModule.BasicCompactionEngine {
    async summarize(input, agent, requestSignal) {
      if (spliceDuringSummary && agent.session === source) {
        spliceDuringSummary = false;
        splice = source.append('agent/inbox/spliced', {
          target: 'next-turn', start: 0, removedCount: 0, inserted: [],
        });
      }
      return super.summarize(input, agent, requestSignal);
    }
  }

  try {
    await ctx.plugin(sessionModule.SessionStore);
    await ctx.plugin(projectionModule.SessionProjectionRegistry);
    await ctx.plugin(meterModule.TokenMeter ?? meterModule.default);
    await ctx.plugin(llm.LlmRuntime ?? llm.default);
    await ctx.plugin(commandModule.CommandRuntime ?? commandModule.default);
    await ctx.plugin(agentModule.AgentRegistry);
    ctx.llm.registerAdapter([provider], new FixtureAdapter());
    await ctx.plugin(FixtureEngine, {
      auto: false, maxTokens: 8192, summarizationProvider: provider, summarizationModel: model,
    });
    ctx.provide('connection', { rpc: { handle(channel, handler) {
      assert.equal(channel, '/codex-compact');
      rpc = handler;
      return () => {};
    } } });
    ctx.provide('webServer', {});

    const makeAgent = async (session, options = {}) => {
      let pending = Promise.resolve();
      let busy = false;
      const agent = {
        id: session.id,
        session,
        options: { provider, model, ...options },
        status: 'idle',
        whenIdle: () => pending,
        runMaintenance(task) {
          if (busy) throw new Error('fixture agent is busy');
          busy = true;
          pending = Promise.resolve().then(() => task(signal)).finally(() => { busy = false; });
          return pending;
        },
        followup(message) {
          const received = deliveries.get(session.id) ?? [];
          received.push(structuredClone(message));
          deliveries.set(session.id, received);
          pending = pending.then(async () => {
            const turn = ctx.agents.turnBoundaryOf(session).lastTurn + 1;
            session.append('turn/start', { turn });
            if (message.content.length > 0) session.append('user/message', message, { surfaceOp: 'append' });
            const messages = session.deriveMessages();
            try {
              for await (const chunk of ctx.llm.stream({
                provider, model, sessionId: session.id, purpose: 'conversation', messages, signal,
              })) {
                if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
                  throw Object.assign(new Error(chunk.reason.failure.message), { code: chunk.reason.failure.code });
                }
              }
              session.append('turn/end', { turn, reason: { kind: 'completed' } });
            } catch (error) {
              const failures = errors.get(session.id) ?? [];
              failures.push(error);
              errors.set(session.id, failures);
              session.append('turn/end', { turn, reason: { kind: 'error', error: { message: error.message } } });
            }
          });
        },
      };
      agent.ctx = scopeModule.createScope(ctx, agent).ctx;
      await ctx.agents.register(agent);
      return agent;
    };

    ctx.agents.setFactory({
      async createAgent(_owner, options) {
        const session = ctx.sessions.create(options.sessionId, {
          seed: options.seed,
          meta: options.meta,
          inheritedEventCount: options.inheritedEventCount,
        });
        const agent = await makeAgent(session, options.agentOptions);
        if (options.setup) await options.setup(agent.ctx, agent);
        return { agent };
      },
    });
    await ctx.plugin(plugin, { summaryProvider: provider, summaryModel: model });
    assert.equal(typeof rpc, 'function', 'the real plugin registers its owner RPC');
    const call = (method, payload, kind = 'owner') => rpc(method, payload, signal, { principal: { kind } });

    // Run the installed initializer with inert UI/transport wiring to retain its real command controller.
    const host = {
      sessions: ctx.sessions,
      agents: ctx.agents,
      llm: ctx.llm,
      sessionProjections: ctx.sessionProjections,
      sessionQuery: {
        async observeSession(id) {
          const session = ctx.sessions.get(id);
          assert.ok(session, 'fork observes only this fixture SessionStore');
          return {
            header: session.header,
            events: session.snapshotEvents(),
            persistedEventCount: session.seq,
            projections: ctx.sessionProjections.snapshot(session),
            [Symbol.dispose]() {},
          };
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider, model }) },
      workspaceRegistry: { list: () => [] },
      attachments: { imageLimits: {
        maxImageBytes: 1024, maxImagesPerMessage: 4, maxMessageImageBytes: 4096,
        maxImagePixels: 1024, maxImageDimension: 32, mediaTypes: ['image/png'],
      } },
      fileUploads: { registerAgentResolver: () => () => {} },
      typert: {
        resources: { register() {} },
        lookups: { configure() {} },
        contexts: { configureHost() {} },
      },
      fiber: { assertActive() {} },
      get: name => ctx.get(name),
      effect: effect => effect(),
      on: () => () => {},
      plugin() {},
    };
    const controller = Object.create(controllerModule.SessionController.prototype);
    Object.defineProperty(controller, 'ctx', { value: host });
    controller.listWorkSliceMs = 16;
    controller.promotions = new Set();
    await controller[Service.init]();
    assert.equal(typeof controller.commands?.fork, 'function', 'installed initialization owns the real fork command');

    source = ctx.sessions.create(`session-${randomUUID()}`);
    const sourceAgent = await makeAgent(source);
    const append = { surfaceOp: 'append' };
    const user = content => llm.createUserMessage({ content, source: { kind: 'user', clientTimeZone: 'Asia/Shanghai' } });
    source.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('Run only the offline fork fixture.') }, append);
    source.append('turn/start', { turn: 1 });
    source.append('user/message', user([{ type: 'text', text: 'Earlier fixture work.' }]), append);
    for (let step = 1; step <= 101; step += 1) {
      const callId = `fixture-tool-${step}`;
      source.append('step/start', { turn: 1, step });
      source.append('assistant/message', {
        turn: 1, step, stream: [],
        message: llm.createAssistantMessage({
          source: { provider, model },
          content: [
            { type: 'text', text: `Earlier step ${step}: ` + 'Preserve the verified decisions and implementation detail. '.repeat(8) },
            { type: 'tool-call', id: callId, name: 'offline_fixture', arguments: '{}' },
          ],
        }),
      }, append);
      source.append('tool/call', { turn: 1, step, callId, name: 'offline_fixture', arguments: '{}' });
      source.append('tool/result', {
        turn: 1, step,
        message: llm.createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: `Offline result ${step}.` }] }),
      }, append);
      source.append('step/end', { turn: 1, step });
    }
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    source.append('turn/start', { turn: 2 });
    const content = [
      { type: 'text', text: '  Exact failed input\nKeep all whitespace, images and files.  ' },
      { type: 'image', attachment: { attachmentId: 'fork-fixture-image', mediaType: 'image/png', bytes: 100, width: 1, height: 1 } },
      { type: 'text', text: '\nSecond ordered text block.' },
      { type: 'file', attachment: { attachmentId: 'fork-fixture-file', name: 'fixture.txt', bytes: 50 } },
    ];
    const original = source.append('user/message', user(content), append);
    ctx.emit('agent/error', { agent: sourceAgent, turn: 2, error: new Error('session_turn_limit_exceeded') });
    const failedTurnEnd = source.append('turn/end', {
      turn: 2, reason: { kind: 'error', error: { code: 'session_turn_limit_exceeded', message: 'offline fixture' } },
    });
    const prepared = await call('prepare-recovery', { sessionId: source.id });
    assert.deepEqual(prepared, { ok: true, value: { messageSeq: original.seq, messageId: original.data.id } });
    spliceDuringSummary = true;
    const compact = await ctx.commands.execute(sourceAgent, '/compact', [], signal);
    assert.equal(compact.result.kind, 'success');
    assert.equal(summaries.length, 1);
    const events = source.snapshotEvents();
    const start = events.find(event => event.type === 'compaction/start');
    const summary = events.find(event => event.type === 'compaction/summary');
    const replacement = events.find(event => event.type === 'user/message' && event.surfaceOp?.op === 'replace');
    const end = events.find(event => event.type === 'compaction/end');
    const done = events.find(event => event.type === 'command/done' && event.data.commandId === compact.commandId);
    assert.ok(failedTurnEnd.seq < start.seq && start.seq < splice.seq && splice.seq < summary.seq);
    assert.ok(summary.seq < replacement.seq && replacement.seq < end.seq && end.seq < done.seq);

    const ordinaryId = (await controller.fork({ sessionId: source.id })).sessionId;
    const ordinary = ctx.agents.get(ordinaryId);
    const countAssistants = session => session.deriveMessages().filter(message => message.role === 'assistant').length;
    assert.equal(ordinary.session.inheritedEventCount, splice.seq);
    assert.ok(countAssistants(ordinary.session) >= 100, 'the native omitted boundary reproduces the lost replacement');
    assert.equal(ordinary.session.surface.nodes.includes(replacement.seq), false);
    assert.equal((await call('resend-recovery', { sessionId: ordinaryId, ...prepared.value })).ok, true);
    await ordinary.whenIdle();
    assert.match(errors.get(ordinaryId)?.[0]?.message ?? 'no model failure', /session_turn_limit_exceeded/);
    assert.ok(requests.find(request => request.sessionId === ordinaryId).messages.filter(message => message.role === 'assistant').length >= 100);

    const boundary = await call('recovery-boundary', { sessionId: source.id, commandId: compact.commandId });
    assert.equal(boundary.ok, true);
    assert.equal(boundary.value.atSeq, done.seq);
    // After a real compaction the recovery must report a turn count the child
    // can actually run under, otherwise it would fork straight into the limit.
    assert.ok(boundary.value.carriedModelTurns < boundary.value.budget,
      `recovery carries ${boundary.value.carriedModelTurns} turns against a ${boundary.value.budget} budget`);
    const bareBoundary = await call('recovery-boundary', { sessionId: source.id });
    assert.equal(bareBoundary.ok, true);
    assert.equal(bareBoundary.value.atSeq, source.seq - 1);
    assert.equal((await call('recovery-boundary', { sessionId: source.id, commandId: compact.commandId }, 'viewer')).ok, false);
    assert.equal((await call('recovery-boundary', { sessionId: source.id, commandId: 'not-a-real-command' })).ok, false);
    const forkExplicit = async () => {
      const result = await controller.fork({ sessionId: source.id, atSeq: boundary.value.atSeq });
      const agent = ctx.agents.get(result.sessionId);
      assert.notEqual(agent.id, source.id);
      assert.equal(agent.session.inheritedEventCount, done.seq + 1);
      assert.ok(agent.session.surface.nodes.includes(replacement.seq));
      assert.ok(agent.session.deriveMessages().some(message => message.source?.kind === 'compact-checkpoint'));
      assert.equal(countAssistants(agent.session), 0);
      assert.deepEqual(agent.session.eventAt(original.seq).data.content, content);
      return agent;
    };
    const child = await forkExplicit();
    const retry = { sessionId: child.id, ...prepared.value };
    const results = await Promise.all([call('resend-recovery', retry), call('resend-recovery', retry)]);
    assert.ok(results.every(result => result.ok));
    await child.whenIdle();
    await call('resend-recovery', retry);
    await child.whenIdle();
    assert.equal(deliveries.get(child.id).length, 1);
    assert.deepEqual(deliveries.get(child.id)[0].content, []);
    assert.equal(deliveries.get(child.id)[0].source.kind, 'retry');
    assert.equal(errors.has(child.id), false);
    const childRequests = requests.filter(request => request.sessionId === child.id);
    assert.equal(childRequests.length, 1, 'duplicates do not send another model request');
    const assertProjectedContent = message => {
      assert.ok(message.content.some(block => block.type === 'image' && block.attachment.attachmentId === 'fork-fixture-image'));
      const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      assert.ok(text.includes(content[0].text));
      assert.ok(text.includes(content[2].text));
      assert.match(text, /fixture\.txt/);
      assert.match(text, /50 bytes/);
      assert.equal(message.content.some(block => block.type === 'file'), false);
    };
    assert.equal(childRequests[0].messages.filter(message => message.role === 'assistant').length, 0);
    assertProjectedContent(childRequests[0].messages.find(message => message.id === original.data.id));
    assert.deepEqual(child.session.eventAt(original.seq).data.content, content);
    assert.ok(childRequests[0].messages.some(message => message.content.some(block => block.type === 'text' && block.text.includes('FORK-BOUNDARY-CHECKPOINT'))));

    const manual = await forkExplicit();
    const manualRetry = { sessionId: manual.id, ...prepared.value, repeat: true };
    await Promise.all([call('resend-recovery', manualRetry), call('resend-recovery', manualRetry)]);
    await manual.whenIdle();
    assert.equal(deliveries.get(manual.id).length, 1);
    assert.deepEqual(deliveries.get(manual.id)[0].content, content);
    assert.equal(deliveries.get(manual.id)[0].source.clientTimeZone, 'Asia/Shanghai');
    assert.equal(errors.has(manual.id), false);
    const manualRequests = requests.filter(request => request.sessionId === manual.id);
    assert.equal(manualRequests.length, 1);
    assertProjectedContent(manualRequests[0].messages.at(-1));
    assert.deepEqual(manual.session.deriveMessages().at(-1).content, content);
    assert.equal(manualRequests[0].messages.filter(message => message.role === 'assistant').length, 0);
    console.log(`PASS native default fork reproduces ${countAssistants(ordinary.session)} assistants; explicit command/done cut preserves checkpoint and attachments with one offline request per recovery`);
    return { inheritedAssistantCount: countAssistants(ordinary.session), explicitAssistantCount: 0, summaryRequests: summaries.length, childRequests: childRequests.length };
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await ctx.fiber.dispose();
  }
};

if (require.main === module) {
  module.exports().catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
  });
}
