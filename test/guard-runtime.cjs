const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyGuardRuntime() {
  const root = path.resolve(__dirname, '..');
  const loadLocal = name => import(pathToFileURL(path.join(root, name)).href);
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })).href);
  const [{ createGuardState, turnFeedback }, guard, plugin, { Context }, sessions, llm, commands, agents, scope, basic, meter, projections] = await Promise.all([
    loadLocal('guard-state.js'), loadLocal('turn-guard.js'), loadLocal('index.js'),
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-commands'), load('@deepseek-ai/dsh-agent'), load('@deepseek-ai/dsh-scope'),
    load('@deepseek-ai/dsh-compaction-basic'), load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-session-projection'),
  ]);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-turn-guard-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const signal = new AbortController().signal;
  const sent = [];
  let rpc;
  let rejectNext = false;
  let rejectTurnLimit = false;
  class Adapter extends llm.LlmAdapter {
    async *stream(options) {
      sent.push(options);
      if (rejectTurnLimit) {
        rejectTurnLimit = false;
        yield { type: 'finish', reason: { kind: 'error', failure: {
          code: 'session_turn_limit_exceeded', status: 400,
          message: 'This conversation has reached 100 model turns.',
        } } };
      } else if (rejectNext) {
        rejectNext = false;
        yield { type: 'finish', reason: { kind: 'error', failure: {
          code: 'INVALID_REQUEST', status: 400,
          message: 'xingchi API error (400): {"code":"session_turn_limit_exceeded","message":"This conversation has reached 100 model turns."}',
        } } };
      } else {
        yield { type: 'text-delta', index: 0, text: 'Offline response.' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  }
  try {
    assert.deepEqual(turnFeedback({ code: 'session_turn_limit_exceeded', max_model_turns: 100 }, { user: 1, model: 20 }), { metric: 'model', limit: 95 });
    assert.deepEqual(turnFeedback('session_turn_limit_exceeded: 当前会话模型已回复 100 轮', { user: 1, model: 20 }), { metric: 'model', limit: 10 });
    assert.equal(turnFeedback('some unrelated 400: reached 100 model turns', { user: 1, model: 20 }), null);
    assert.equal(turnFeedback('session_turn_limit_exceeded: reached 100 model turns', { user: 1, model: 0 }), null);
    assert.deepEqual(turnFeedback({ error: { code: 'session_turn_limit_exceeded', max_turns: 8 } }, { user: 9, model: 20 }), { metric: 'user', limit: 8 });
    const file = path.join(directory, 'state-unit.json');
    let now = Date.now();
    const first = await createGuardState(file, {}, () => now);
    const second = await createGuardState(file, {}, () => now);
    await Promise.all([
      first.observe('xingchi-fixture', 'model-A', { code: 'session_turn_limit_exceeded', max_model_turns: 15 }, { model: 15 }),
      second.observe('xingchi-fixture', 'model-B', { code: 'session_turn_limit_exceeded', max_model_turns: 10 }, { model: 10 }),
    ]);
    const restored = await createGuardState(file, {}, () => now);
    assert.equal(restored.limits('xingchi-fixture', 'model-A').learnedMaxModelTurns, 10);
    assert.equal(restored.limits('xingchi-fixture', 'model-B').learnedMaxModelTurns, 5);
    await restored.observe('xingchi-fixture', 'model-A', { code: 'session_turn_limit_exceeded', max_model_turns: 100 }, { model: 100 });
    assert.equal(restored.limits('xingchi-fixture', 'model-A').learnedMaxModelTurns, 10);
    now += 60 * 60 * 1000 + 1;
    assert.deepEqual(restored.limits('xingchi-fixture', 'model-A'), {});
    assert.doesNotMatch(await fs.readFile(file, 'utf8'), /model-A|model-B|xingchi-fixture/);
    await fs.writeFile(path.join(directory, 'blocked-parent'), 'offline fixture');
    const unwritable = await createGuardState(path.join(directory, 'blocked-parent', 'state.json'));
    await unwritable.observe('xingchi-fixture', 'offline', { code: 'session_turn_limit_exceeded', max_model_turns: 8 }, { model: 8 });
    assert.equal(unwritable.limits('xingchi-fixture', 'offline').learnedMaxModelTurns, 3);
    console.log('PASS turn feedback learns conservative budgets with hashed scopes, expiry, monotonic limits, serialized writes and cache failure tolerance');

    await ctx.plugin(sessions.SessionStore);
    await ctx.plugin(projections.SessionProjectionRegistry);
    await ctx.plugin(llm.LlmRuntime ?? llm.default);
    await ctx.plugin(commands.CommandRuntime ?? commands.default);
    await ctx.plugin(agents.AgentRegistry);
    await ctx.plugin(meter.TokenMeter ?? meter.default);
    await ctx.plugin(basic.BasicCompactionEngine, { auto: false, maxTokens: 8192 });
    ctx.llm.registerAdapter(['xingchi-fixture', 'other-fixture'], new Adapter());
    ctx.provide('connection', { rpc: { handle(_channel, handler) { rpc = handler; return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});
    const session = ctx.sessions.create(randomUUID());
    const agent = { id: session.id, session, options: { provider: 'xingchi-fixture', model: 'offline' }, whenIdle: async () => {} };
    agent.ctx = scope.createScope(ctx, agent).ctx;
    await ctx.agents.register(agent);
    const descriptor = ctx.commands.list(agent).find(command => command.name === 'turn-guard');
    assert.match(descriptor.input.hint, /historyPacking:false/);
    const call = (method, payload, kind = 'owner') => rpc(method, payload, signal, { principal: { kind } });
    assert.equal((await call('get-guard', {}, 'viewer')).ok, false);
    assert.equal((await call('set-guard', { maxTurns: 1 })).ok, false);
    assert.equal((await call('set-guard', { madeUpOption: 4 })).ok, false);
    assert.equal((await call('set-guard', { maxTurns: 15, maxModelTurns: 15 })).ok, true);
    const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
    for (let index = 0; index < 25; index += 1) {
      session.append('user/message', user(`USER-${index}`), { surfaceOp: 'append' });
      session.append('assistant/message', { turn: 1, step: index + 1, stream: [], message: llm.createAssistantMessage({ source: { provider: 'xingchi-fixture', model: 'offline' }, content: [{ type: 'text', text: `ASSISTANT-${index}` }] }) }, { surfaceOp: 'append' });
    }
    session.append('user/message', user('CURRENT-REQUEST-WHITESPACE  \n'), { surfaceOp: 'append' });
    const original = session.snapshotEvents();
    const options = Object.freeze({
      provider: 'xingchi-fixture', model: 'offline', purpose: 'conversation', sessionId: session.id,
      messages: Object.freeze(session.deriveMessages()), signal,
    });
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.length, 1);
    assert.notEqual(sent[0].sessionId, session.id, 'the upstream session id must be rotated');
    assert.match(sent[0].sessionId, /^rot-[0-9a-f]{24}$/);
    const firstRotatedId = sent[0].sessionId;
    assert.ok(guard.countGuardTurns(sent[0].messages).user <= 15);
    assert.ok(guard.countGuardTurns(sent[0].messages).model <= 15);
    assert.deepEqual(session.snapshotEvents(), original);
    assert.equal(sent[0].messages.at(-1).content[0].text, 'CURRENT-REQUEST-WHITESPACE  \n');
    assert.equal(ctx.sessions.list().length, 1);
    const status = await call('get-guard', { sessionId: session.id });
    assert.equal(status.ok, true);
    assert.equal(status.value.lastRequest.upstreamSessionId, firstRotatedId);
    assert.ok(status.value.lastRequest.packedMessages > 0);
    await call('set-guard', { maxTurns: 15, maxModelTurns: 15 });
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.length, 2, 'the same local session reuses its rotated upstream id');
    assert.equal(sent[1].sessionId, firstRotatedId);
    assert.equal((await ctx.commands.execute(agent, '/turn-guard', [], signal)).result.kind, 'success');
    assert.equal((await ctx.commands.execute(agent, '/turn-guard maxModelTurns:1', [], signal)).result.kind, 'error');
    for await (const _ of ctx.llm.stream({ ...options, provider: 'other-fixture' })) {}
    assert.equal(sent.at(-1).messages, options.messages);
    await call('set-guard', { historyPacking: false });
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).messages, options.messages);
    assert.equal(sent.at(-1).sessionId, session.id, 'disabled guard sends the real local session id');
    await call('set-guard', { historyPacking: true, maxTurns: 0, maxModelTurns: 0, contextCompression: false });
    rejectNext = true;
    const failedChunks = [];
    for await (const chunk of ctx.llm.stream(options)) failedChunks.push(chunk);
    assert.equal(failedChunks.at(-1).reason.kind, 'error');
    const learned = (await call('get-guard', { sessionId: session.id })).value.learned.learnedMaxModelTurns;
    assert.equal(learned, 12);
    for await (const _ of ctx.llm.stream(options)) {}
    assert.ok(guard.countGuardTurns(sent.at(-1).messages).model <= learned);
    assert.notEqual(sent.at(-1).sessionId, session.id);
    rejectTurnLimit = true;
    const failedId = sent.at(-1).sessionId;
    for await (const chunk of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).sessionId, failedId);
    assert.equal((await call('get-guard', { sessionId: session.id })).value.lastRequest.rotationFailures, 2,
      'the earlier wrapped limit error also invalidated a rotated id');
    for await (const _ of ctx.llm.stream(options)) {}
    assert.notEqual(sent.at(-1).sessionId, failedId, 'a turn-limit failure invalidates the rotated id');
    assert.match(sent.at(-1).sessionId, /^rot-[0-9a-f]{24}$/);
    rejectTurnLimit = true;
    const lastRotatedId = sent.at(-1).sessionId;
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).sessionId, lastRotatedId);
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).sessionId, session.id, 'after repeated turn-limit failures rotation is disabled and the real id is used');
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).sessionId, session.id, 'rotation stays disabled for this identity');
    const cache = await fs.readFile(path.join(directory, 'dsh-codex-turn-guard.json'), 'utf8');
    assert.doesNotMatch(cache, /CURRENT-REQUEST|ASSISTANT-|USER-/);
    assert.ok((await ctx.commands.execute(agent, '/turn-guard historyPacking:false', [], signal)).result.kind === 'success');
    assert.equal((await call('get-guard', {})).value.settings.historyPacking, false);
    assert.equal((await ctx.commands.execute(agent, '/turn-guard reset', [], signal)).result.kind, 'success');
    assert.equal((await call('get-guard', {})).value.settings.historyPacking, true);
    console.log('PASS installed LlmRuntime protects requests in the same session, preserves original events, exposes settings and learns without replay');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
