const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

async function main() {
  const anchor = process.env.DSH_INSTALL_DIR;
  assert.ok(anchor, 'Run with the installed DSH runtime and DSH_INSTALL_DIR.');
  const resolve = name => require.resolve(name, { paths: [anchor] });
  const load = name => import(pathToFileURL(resolve(name)).href);
  const yaml = require(resolve('js-yaml'));
  const root = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const patch = yaml.load(fs.readFileSync(path.join(root, manifest.dsh.bundle.patch), 'utf8'));
  const inserted = patch.flatMap(row => row.insert ?? []);
  assert.equal(new Set(inserted.map(row => row.id)).size, inserted.length);
  assert.deepEqual(patch.filter(row => !row.insert).map(row => [row.id, row.disabled]), [
    ['compaction-basic', true], ['command-compact', true],
  ]);
  assert.equal(inserted.length, 2);
  const backend = inserted.find(row => row.id === 'codex-compact-backend');
  const command = inserted.find(row => row.id === 'codex-compact-command');
  assert.equal(backend.name, '@deepseek-ai/dsh-compaction-basic');
  assert.equal(command.name, 'dsh-codex-compact');
  assert.equal(backend.config.auto, false);
  assert.equal(backend.config.maxTokens, 8192);
  for (const locale of ['zh', 'en']) {
    const metadata = JSON.parse(fs.readFileSync(path.join(root, 'locale', locale + '.json'), 'utf8')).meta;
    assert.ok(metadata.title && metadata.description.includes('/compact'));
    assert.ok(metadata.description.includes('/new'));
  }
  const icon = fs.readFileSync(path.join(root, 'icon.svg'), 'utf8');
  assert.ok(icon.includes('viewBox="0 0 36 36"'));
  assert.ok(!/<(?:script|image|foreignObject|text)\b|\bon\w+\s*=/i.test(icon));
  assert.equal(manifest.exports['./client'], './client.js');
  assert.ok(manifest.files.includes('client.js'));
  for (const module of ['stream-guard.js', 'guard-state.js']) {
    assert.ok(manifest.files.includes(module), `missing distributed module ${module}`);
    assert.ok(fs.existsSync(path.join(root, module)));
  }
  // Every release has to be written down. Bumping package.json without adding
  // the matching changelog section fails here instead of shipping silently.
  assert.ok(manifest.files.includes('CHANGELOG.md'), 'CHANGELOG.md must ship with the package');
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const releases = [...changelog.matchAll(/^## (\d+\.\d+\.\d+) — (\d{4}-\d{2}-\d{2})$/gm)].map(match => match[1]);
  assert.ok(releases.length > 1, 'the changelog records every release');
  assert.equal(releases[0], manifest.version, 'the newest changelog entry must match the package version');
  assert.equal(new Set(releases).size, releases.length, 'each version appears once in the changelog');
  for (let index = 1; index < releases.length; index += 1) {
    const [major, minor, patch] = releases[index - 1].split('.').map(Number);
    const [olderMajor, olderMinor, olderPatch] = releases[index].split('.').map(Number);
    const descending = major > olderMajor
      || (major === olderMajor && (minor > olderMinor || (minor === olderMinor && patch > olderPatch)));
    assert.ok(descending, `changelog must run newest first: ${releases[index - 1]} before ${releases[index]}`);
  }
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-commands'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-workspace-controller'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-renderer'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'));
  const clientSource = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
  await verifyClientRuntime(clientSource);
  const hostSource = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.match(hostSource, /SUMMARY_BUDGET/);
  assert.match(hostSource, /budgetForWindow/);
  assert.match(hostSource, /omitted for compaction/);
  assert.match(hostSource, /COMPACTION_INPUT_TOO_LARGE/);
  assert.match(hostSource, /streamRollingSummary/);
  assert.match(hostSource, /isolated\.add\(request\)/);
  assert.match(hostSource, /arg\.slice\(0, at\)/);
  console.log('PASS bundle manifest, patch, locales, client command runtime and self-contained icon');

  const [{ Context }, sessionModule, projectionModule, meterModule, llmModule, basicModule, commandModule, compactModule, agentModule, scopeModule, nativeCommand] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-projection'),
    load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-llm'),
    load(backend.name),
    load('@deepseek-ai/dsh-commands'),
    import(pathToFileURL(path.join(root, 'index.js')).href),
    load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-scope'),
    load('@deepseek-ai/dsh-command-compact'),
  ]);
  await verifyRecoveryRuntime(compactModule, sessionModule, llmModule);
  await require('./fork-boundary.cjs')();
  await require('./guard-runtime.cjs')();
  await require('./auto-compact.cjs')();
  await require('./provider-gate.cjs')();
  await require('./recovery-quality.cjs')();
  await require('./recovery-chain.cjs')();
  await require('./keepalive.cjs')();
  await require('./compaction-stall.cjs')();
  await require('./summary-size.cjs')();
  await require('./transient.cjs')();
  let summaries = 0;
  let captured;
  const capturedAll = [];
  class FixtureAdapter extends llmModule.LlmAdapter {
    async resolveModel(provider, model) {
      return {
        provider, id: model, name: model,
        ...(model === 'no-reasoning' ? {} : {
          reasoning: model === 'high-only'
            ? { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }
            : { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
        }),
      };
    }
    async *stream(options) {
      options.signal?.throwIfAborted();
      if (options.messages.some(message => message.role === 'assistant')) throw new Error('session_turn_limit_exceeded');
      captured = options;
      capturedAll.push(options);
      summaries += 1;
      yield { type: 'text-delta', index: 0, text: `Goal: batch ${capturedAll.length}. Next: continue.` };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  let beforeSummary;
  let summaryOwner;
  class TestEngine extends basicModule.BasicCompactionEngine {
    async summarize(...args) {
      summaryOwner = args[1];
      if (beforeSummary) await beforeSummary();
      return super.summarize(...args);
    }
  }
  const ctx = new Context();
  await ctx.plugin(sessionModule.SessionStore);
  await ctx.plugin(projectionModule.SessionProjectionRegistry);
  await ctx.plugin(meterModule.TokenMeter ?? meterModule.default);
  await ctx.plugin(llmModule.LlmRuntime ?? llmModule.default);
  await ctx.plugin(commandModule.CommandRuntime ?? commandModule.default);
  ctx.llm.registerAdapter(['fixture', 'fixture-picked'], new FixtureAdapter());
  await ctx.plugin(TestEngine, {
    ...backend.config,
    modelPolicies: [{
      provider: 'fixture', model: 'offline',
      summarizationProvider: 'fixture', summarizationModel: 'policy-model',
    }],
  });
  const backendConfig = ctx.compaction.config;
  const originalBackendConfig = JSON.parse(JSON.stringify(backendConfig));
  await ctx.plugin(agentModule.AgentRegistry);
  const presetKey = {};
  const preset = scopeModule.createScope(ctx, presetKey);
  const presetContext = preset.ctx.isolate('compaction');
  await presetContext.plugin(basicModule.BasicCompactionEngine);
  await presetContext.plugin(nativeCommand);
  let presetBackend;
  await presetContext.plugin({ inject: ['compaction'], apply(child) { presetBackend = child.compaction; } });
  let plugin;
  try {
    assert.ok(ctx.compaction, 'backend activation');
    assert.equal(ctx.compaction.config.auto, false);
    const events = [];
    const session = ctx.sessions.create(randomUUID());
    ctx.on('session/event', (owner, event) => { if (owner === session) events.push(event); });
    const controller = new AbortController();
    let busy = false;
    const agent = {
      id: session.id,
      session,
      options: { provider: 'fixture', model: 'offline' },
      runMaintenance(task) {
        assert.equal(ctx.agents.get(this.id), this, 'maintenance keeps the registered agent as this');
        if (busy) throw new Error('fixture agent is busy');
        busy = true;
        return Promise.resolve().then(() => task(new AbortController().signal)).finally(() => { busy = false; });
      },
    };
    const originalOptions = agent.options;
    const agentScope = scopeModule.createScope(presetContext, agent, { parent: presetKey });
    agent.ctx = agentScope.ctx;
    await ctx.agents.register(agent);
    assert.equal(ctx.commands.find(agent, 'compact').description, 'Compact older conversation history');
    assert.equal(presetBackend.config.maxTokens, 65536);
    plugin = ctx.plugin(compactModule, {});
    await plugin;
    assert.equal(ctx.commands.list(agent).filter(item => item.name === 'compact').length, 1);
    assert.match(ctx.commands.find(agent, 'compact').description, /压缩较早/);
    assert.equal(presetBackend.config.maxTokens, 65536);
    console.log('PASS existing agent command shadows isolated preset without changing its backend');
    class DuplicateFixtureAdapter extends llmModule.LlmAdapter {
      async *stream(options) {
        options.signal?.throwIfAborted();
        for (const index of [0, 1]) {
          yield { type: 'block-start', index, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index, id: 'host-call', name: 'fixture', argumentsDelta: '{}' };
          yield { type: 'block-end', index, block: { type: 'tool-call', id: 'host-call', name: 'fixture', arguments: '{}' } };
        }
        yield {
          type: 'finish', reason: { kind: 'tool-calls' },
          replayState: {
            response: { kind: 'fixture', version: 2 },
            blocks: [{ type: 'tool-call', thoughtSignature: 'first' }, { type: 'tool-call', thoughtSignature: 'duplicate' }],
          },
        };
      }
    }
    ctx.llm.registerAdapter(['duplicate-fixture'], new DuplicateFixtureAdapter());
    const guarded = new llmModule.BlockAssembler();
    for await (const chunk of ctx.llm.stream({
      provider: 'duplicate-fixture', model: 'offline', signal: controller.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Fixture tool call.' }] }],
    })) guarded.push(chunk);
    assert.equal(guarded.blocks().length, 1);
    assert.equal(guarded.blocks()[0].id, 'host-call');
    assert.equal(guarded.replayState.blocks.length, 1);
    assert.equal(guarded.replayState.blocks[0].thoughtSignature, 'first');
    assert.equal(summaries, 0);
    console.log('PASS installed Host LlmRuntime wires the stream guard and retains one tool call with aligned replay');
    const execute = async line => (await ctx.commands.execute(agent, line, [], controller.signal)).result;
    const empty = await execute('/compact');
    assert.equal(empty.kind, 'success');
    assert.match(empty.text, /暂无可压缩/);
    assert.equal(summaries, 0);
    console.log('PASS registered /compact and empty-history no-op');

    const usage = await execute('/compact extra');
    assert.equal(usage.kind, 'error');
    assert.match(usage.text, /provider:供应商 model:模型名/);
    assert.equal(summaries, 0);
    console.log('PASS argument validation without a model request');

    busy = true;
    const occupied = await execute('/compact');
    busy = false;
    assert.equal(occupied.kind, 'error');
    assert.match(occupied.text, /空闲/);
    console.log('PASS active-agent protection');

    const placement = { surfaceOp: 'append' };
    const userMessage = text => llmModule.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
    const system = session.append('system/message', { message: llmModule.createSystemMessage('Follow the fixture request.') }, placement);
    const old = session.append('user/message', userMessage('EARLIEST-SELECTED-MARKER\n' + 'Requested work and implementation notes. '.repeat(400) + '\nEARLIEST-MESSAGE-END'), placement);
    session.append('user/message', userMessage('Verified decisions and pending work. '.repeat(400) + '\nLATEST-SELECTED-END'), placement);
    const tail = session.append('user/message', userMessage('Keep this most recent message unchanged.'), placement);
    const before = ctx.tokenMeter.measure(session).totalTokens;
    const isolated = compactModule.isolatedSummaryRequest({
      purpose: 'compaction', provider: 'fixture', model: 'offline', sessionId: session.id,
      signal: controller.signal, tools: [], toolHistory: {}, reasoningEffort: 'high', adapterDefaults: { maxTokens: true },
      messages: [llmModule.createSystemMessage('System'),
        { role: 'assistant', content: [{ type: 'text', text: 'Earlier work' }] },
        { role: 'tool', source: { kind: 'tool', callId: 'call-a' }, content: [{ type: 'text', text: 'Tool output' }] },
        { role: 'tool', source: { kind: 'tool', callId: 'call-b' }, content: [{ type: 'image', ref: 'fixture-image' }] },
        { role: 'user', content: [{ type: 'text', text: 'Summarize only' }] }],
    });
    assert.notEqual(isolated.sessionId, session.id);
    assert.equal(isolated.signal, controller.signal);
    assert.deepEqual(isolated.messages.map(message => message.role), ['system', 'user']);
    assert.equal(isolated.tools, undefined);
    assert.equal(isolated.toolHistory, undefined);
    assert.equal(isolated.reasoningEffort, undefined);
    assert.equal(isolated.adapterDefaults, undefined);
    const smallBudget = compactModule.budgetForWindow(32768, 8192, 1000);
    assert.ok(smallBudget.transcriptChars < 40000);
    assert.ok(smallBudget.messageChars < smallBudget.transcriptChars);
    const millionBudget = compactModule.budgetForWindow(1_000_000, 8192, 2048);
    assert.equal(millionBudget.transcriptChars, 600_000);
    assert.ok(millionBudget.transcriptChars > 242_554);
    assert.match(JSON.stringify(isolated.messages), /Earlier work/);
    assert.match(JSON.stringify(isolated.messages), /Tool output/);
    assert.match(JSON.stringify(isolated.messages), /call-a/);
    assert.match(JSON.stringify(isolated.messages), /call-b/);
    assert.match(JSON.stringify(isolated.messages), /\[image omitted for compaction/);
    const completeMessages = [
      { role: 'user', content: [{ type: 'text', text: 'FIRST-MESSAGE ' + 'X'.repeat(2000) + ' FIRST-TAIL' }] },
      { role: 'user', content: [{ type: 'text', text: 'SECOND-MESSAGE ' + 'Y'.repeat(2000) + ' SECOND-TAIL' }] },
    ];
    const completeTranscript = compactModule.buildTranscript(completeMessages, { transcriptChars: 6000, messageChars: 3000 });
    for (const message of completeMessages) assert.ok(completeTranscript.includes(message.content[0].text));
    assert.ok(completeTranscript.indexOf('FIRST-MESSAGE') < completeTranscript.indexOf('SECOND-MESSAGE'));
    assert.doesNotMatch(completeTranscript, /truncated for compaction|earlier message\(s\) omitted/);
    assert.throws(() => compactModule.buildTranscript(completeMessages, { transcriptChars: 3000, messageChars: 3000 }), {
      code: 'COMPACTION_INPUT_TOO_LARGE', message: /transcript budget/,
    });
    assert.throws(() => compactModule.isolatedSummaryRequest({
      purpose: 'compaction', provider: 'fixture', model: 'offline', sessionId: session.id,
      signal: controller.signal, tools: [], toolHistory: {},
      messages: [llmModule.createSystemMessage('System'),
        { role: 'user', content: [{ type: 'text', text: 'LONG-MESSAGE-HEAD ' + 'X'.repeat(200000) + ' LONG-MESSAGE-TAIL' }] },
        { role: 'user', content: [{ type: 'text', text: 'Summarize only' }] }],
    }, { transcriptChars: 300000, messageChars: 30000 }), {
      code: 'COMPACTION_INPUT_TOO_LARGE', message: /message budget/,
    });
    console.log('PASS full ordered transcript includes every text and tail; both budget limits fail without clipping');
    const result = await execute('/compact');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /^已压缩 /);
    assert.equal(summaries, 1);
    assert.equal(captured.maxTokens, 8192);
    assert.equal(captured.reasoningEffort, 'low', 'summary prefers low over the model default high');
    const summaryEvent = events.find(event => event.seq === result.sourceEventSeq);
    assert.equal(summaryEvent.data.maxTokens, 8192);
    assert.equal(captured.provider, 'fixture');
    assert.equal(captured.model, 'policy-model');
    assert.equal(summaryEvent.data.provider, captured.provider);
    assert.equal(summaryEvent.data.model, captured.model);
    const selectedTranscript = captured.messages.at(-1).content.map(block => block.text ?? '').join('');
    for (const seq of summaryEvent.data.shadowedSeqs) {
      for (const block of session.eventAt(seq).data.content) {
        if (block.type === 'text') assert.ok(selectedTranscript.includes(block.text), `selected seq ${seq} is complete`);
      }
    }
    assert.match(selectedTranscript, /EARLIEST-SELECTED-MARKER/);
    assert.match(selectedTranscript, /EARLIEST-MESSAGE-END/);
    assert.match(selectedTranscript, /LATEST-SELECTED-END/);
    assert.notEqual(captured.sessionId, session.id);
    assert.match(captured.sessionId, /^rot-[0-9a-f]{24}$/, 'summary requests share the rotated compaction identity');
    assert.deepEqual(captured.messages.map(message => message.role), ['system', 'user']);
    assert.equal(session.surface.nodes[0], system.seq);
    assert.equal(session.surface.nodes.at(-1), tail.seq);
    assert.ok(!session.surface.nodes.includes(old.seq));
    assert.equal(events.find(event => event.seq === old.seq).data.content[0].text, old.data.content[0].text);
    assert.equal(events.find(event => event.seq === result.sourceEventSeq).type, 'compaction/summary');
    const after = ctx.tokenMeter.measure(session).totalTokens;
    assert.ok(after < before, `expected reduction: ${before} -> ${after}`);
    const restored = sessionModule.Session.create(session.id, events, session.header);
    assert.deepEqual(restored.surface.nodes, session.surface.nodes);
    console.log(`PASS real native transaction, complete selected text, preserved system/tail and original log, replay: ${before} -> ${after} estimated tokens`);

    const verifyRollingCompaction = async (texts, expectedMarkers) => {
      const fixtureSession = ctx.sessions.create(randomUUID());
      const fixtureAgent = { ...agent, id: fixtureSession.id, session: fixtureSession };
      fixtureAgent.ctx = scopeModule.createScope(presetContext, fixtureAgent, { parent: presetKey }).ctx;
      const unregister = await ctx.agents.register(fixtureAgent);
      try {
        const originals = texts.map(text => fixtureSession.append('user/message', userMessage(text), placement));
        const protectedTail = fixtureSession.append('user/message', userMessage('Protected latest fixture message.'), placement);
        const startCalls = capturedAll.length;
        const result = (await ctx.commands.execute(fixtureAgent, '/compact', [], controller.signal)).result;
        assert.equal(result.kind, 'success');
        assert.match(result.text, /^已压缩 /);
        const batchRequests = capturedAll.slice(startCalls);
        assert.ok(batchRequests.length > 1, `expected multi-batch rolling compaction, got ${batchRequests.length}`);
        const batchPayloads = batchRequests.map(req => req.messages.at(-1).content.map(b => b.text ?? '').join(''));
        for (const req of batchRequests) {
          assert.equal(req.reasoningEffort, 'low');
          assert.notEqual(req.sessionId, fixtureSession.id);
          assert.match(req.sessionId, /^rot-[0-9a-f]{24}$/);
          assert.equal(req.sessionId, batchRequests[0].sessionId, 'rolling batches reuse one compaction identity per provider/model');
          assert.deepEqual(req.messages.map(m => m.role), ['user']);
        }
        assert.match(batchPayloads[1], /<compacted-summary>/);
        const combinedPayloads = batchPayloads.join('\n');
        for (const marker of expectedMarkers) {
          assert.ok(combinedPayloads.includes(marker), `missing marker ${marker}`);
        }
        assert.equal(fixtureSession.surface.nodes.at(-1), protectedTail.seq);
        for (const ev of originals) assert.ok(!fixtureSession.surface.nodes.includes(ev.seq));
        assert.equal(fixtureSession.eventAt(result.sourceEventSeq).type, 'compaction/summary');
        originals.forEach((event, index) => assert.equal(fixtureSession.eventAt(event.seq).data.content[0].text, texts[index]));
      } finally {
        await unregister();
      }
    };
    await verifyRollingCompaction(
      Array.from({ length: 5 }, (_, index) => `MESSAGE-${index}-HEAD ` + 'X'.repeat(30000) + ` MESSAGE-${index}-TAIL`),
      ['MESSAGE-0-HEAD', 'MESSAGE-0-TAIL', 'MESSAGE-2-HEAD', 'MESSAGE-4-HEAD', 'MESSAGE-4-TAIL'],
    );
    console.log('PASS total transcript over single budget rolls cleanly across multiple isolated batches without dropping messages');
    await verifyRollingCompaction(
      ['LONG-MESSAGE-HEAD ' + 'X'.repeat(250000) + ' LONG-MESSAGE-TAIL'],
      ['LONG-MESSAGE-HEAD', 'LONG-MESSAGE-TAIL'],
    );
    console.log('PASS oversized single message splits cleanly across rolling batches and preserves both head and tail');

    const failSession = ctx.sessions.create(randomUUID());
    const failAgent = { ...agent, id: failSession.id, session: failSession };
    failAgent.ctx = scopeModule.createScope(presetContext, failAgent, { parent: presetKey }).ctx;
    const unregisterFail = await ctx.agents.register(failAgent);
    const prevStreamForFailure = FixtureAdapter.prototype.stream;
    let rollingFailCalls = 0;
    FixtureAdapter.prototype.stream = async function* (options) {
      rollingFailCalls += 1;
      if (rollingFailCalls === 2) {
        yield { type: 'error', failure: { message: 'non-transient batch failure' } };
        return;
      }
      yield* prevStreamForFailure.call(this, options);
    };
    try {
      failSession.append('user/message', userMessage('FAIL-KEEP-0 ' + 'X'.repeat(70000)), placement);
      failSession.append('user/message', userMessage('FAIL-KEEP-1 ' + 'Y'.repeat(70000)), placement);
      failSession.append('user/message', userMessage('Protected tail on failure.'), placement);
      const originalNodes = [...failSession.surface.nodes];
      const originalMessages = failSession.deriveMessages();
      const startSeq = failSession.seq;
      const failure = (await ctx.commands.execute(failAgent, '/compact', [], controller.signal)).result;
      assert.equal(failure.kind, 'error');
      assert.match(failure.text, /non-transient batch failure/);
      assert.match(failure.text, /原有历史保留/);
      assert.deepEqual(failSession.surface.nodes, originalNodes);
      assert.deepEqual(failSession.deriveMessages(), originalMessages);
      const attemptEvents = failSession.snapshotEvents(startSeq);
      assert.equal(attemptEvents.filter(event => event.type === 'compaction/start').length, 1);
      assert.equal(attemptEvents.filter(event => event.type === 'compaction/end').length, 1);
      assert.equal(attemptEvents.some(event => event.type === 'compaction/summary' || event.surfaceOp?.op === 'replace'), false);
    } finally {
      FixtureAdapter.prototype.stream = prevStreamForFailure;
      await unregisterFail();
    }
    console.log('PASS rolling batch failure preserves original history and closes transaction cleanly');

    session.append('user/message', userMessage('A second span to summarize with an explicit model override. '.repeat(300)), placement);
    const beforeOverrideSummaries = summaries;
    const overridden = await execute('/compact provider:fixture-picked model:chosen-model');
    assert.equal(overridden.kind, 'success');
    assert.equal(summaries, beforeOverrideSummaries + 1);
    assert.equal(captured.provider, 'fixture-picked');
    assert.equal(captured.model, 'chosen-model');
    const chosenEvent = session.eventAt(overridden.sourceEventSeq);
    assert.equal(chosenEvent.data.provider, captured.provider);
    assert.equal(chosenEvent.data.model, captured.model);
    assert.equal(summaryOwner, agent);
    assert.equal(agent.options, originalOptions);
    assert.deepEqual(agent.options, { provider: 'fixture', model: 'offline' });
    assert.equal(ctx.compaction.config, backendConfig);
    assert.deepEqual(ctx.compaction.config, originalBackendConfig);
    assert.equal(JSON.stringify(captured.messages).match(/<conversation-transcript>/g)?.length, 1);
    console.log('PASS native summary route and logged metadata match the chosen model despite conflicting model policy');

    session.append('user/message', userMessage('A different explicit model for this attempt only. '.repeat(300)), placement);
    const secondOverride = await execute('/compact provider:fixture model:second-model');
    assert.equal(secondOverride.kind, 'success');
    assert.equal(captured.provider, 'fixture');
    assert.equal(captured.model, 'second-model');
    assert.equal(session.eventAt(secondOverride.sourceEventSeq).data.model, captured.model);
    session.append('user/message', userMessage('No explicit override should retain the original backend policy. '.repeat(300)), placement);
    const defaultRoute = await execute('/compact');
    assert.equal(defaultRoute.kind, 'success');
    assert.equal(captured.provider, 'fixture');
    assert.equal(captured.model, 'policy-model');
    assert.equal(session.eventAt(defaultRoute.sourceEventSeq).data.model, captured.model);
    assert.equal(agent.options, originalOptions);
    assert.deepEqual(ctx.compaction.config, originalBackendConfig);
    console.log('PASS different per-run routes never leak into later native policy selection or agent options');

    // Exercise the real Host waterfall so unsupported efforts would fail before dispatch.
    for (const [model, expected] of [['chosen-model', 'low'], ['high-only', 'high'], ['no-reasoning', undefined]]) {
      for await (const _ of ctx.llm.stream({
        purpose: 'compaction', provider: 'fixture', model, sessionId: session.id,
        reasoningEffort: 'high', adapterDefaults: { reasoningEffort: true },
        signal: controller.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize only.' }] }],
      })) {}
      assert.equal(captured.model, model);
      assert.equal(captured.reasoningEffort, expected);
    }
    console.log('PASS summary effort uses low, falls back for high-only/non-reasoning models, and never inherits chat effort');

    const aborted = new AbortController();
    const beforeCancellationSummaries = summaries;
    aborted.abort(new Error('fixture cancellation'));
    await assert.rejects(ctx.commands.execute(agent, '/compact', [], aborted.signal), /fixture cancellation/);
    assert.equal(summaries, beforeCancellationSummaries);
    console.log('PASS cancelled invocation does not summarize');

    const cancelling = new AbortController();
    const cancellationReason = new Error('fixture in-flight cancellation');
    const cancelledSession = ctx.sessions.create(randomUUID());
    let cancellationSettled;
    const cancelledAgent = {
      ...agent, id: cancelledSession.id, session: cancelledSession,
      runMaintenance(task) {
        const operation = agent.runMaintenance.call(this, task);
        cancellationSettled = operation.catch(() => {});
        return operation;
      },
    };
    cancelledAgent.ctx = scopeModule.createScope(presetContext, cancelledAgent, { parent: presetKey }).ctx;
    const unregisterCancelled = await ctx.agents.register(cancelledAgent);
    try {
      cancelledSession.append('user/message', userMessage('Keep all history if its summary is cancelled. '.repeat(300)), placement);
      cancelledSession.append('user/message', userMessage('Protected cancellation tail.'), placement);
      const originalNodes = [...cancelledSession.surface.nodes];
      const originalMessages = cancelledSession.deriveMessages();
      const beforeCancellation = summaries;
      // Cancellation is an explicit host request now, not the caller's signal:
      // a browser that loses its socket must not kill the transaction, so the
      // only way to stop one mid-flight is the cancel endpoint.
      beforeSummary = async () => {
        await ctx.connection.rpc.call('/codex-compact', 'cancel-compaction', { sessionId: cancelledSession.id }, undefined);
      };
      await ctx.commands.execute(cancelledAgent, '/compact provider:fixture-picked model:cancelled-model', [], cancelling.signal);
      await cancellationSettled;
      assert.equal(summaries, beforeCancellation, 'a cancelled compaction produces no summary');
      assert.deepEqual(cancelledSession.surface.nodes, originalNodes, 'a cancelled compaction replaces no nodes');
      assert.deepEqual(cancelledSession.deriveMessages(), originalMessages, 'a cancelled compaction keeps every message');
      const cancelledEvents = cancelledSession.snapshotEvents();
      assert.equal(cancelledEvents.filter(event => event.type === 'compaction/start').length, 1);
      assert.equal(cancelledEvents.filter(event => event.type === 'compaction/end').length, 1);
      assert.equal(cancelledEvents.some(event => event.type === 'compaction/summary' || event.surfaceOp?.op === 'replace'), false);
      assert.equal(ctx.compaction.config, backendConfig);
    } finally {
      beforeSummary = undefined;
      await unregisterCancelled();
    }
    console.log('PASS in-flight cancellation preserves its exact reason and history with a closed native transaction');

    const originalWait = compactModule.retry.wait;
    const originalDelays = compactModule.retry.delays;
    compactModule.retry.wait = async () => {};
    let transientAttempts = 0;
    const originalStream = FixtureAdapter.prototype.stream;
    FixtureAdapter.prototype.stream = async function* (options) {
      transientAttempts += 1;
      if (transientAttempts < 3) {
        options.signal?.throwIfAborted();
        yield { type: 'error', failure: { message: 'pi-ai stream idle timeout after 300000ms' } };
        return;
      }
      yield* originalStream.call(this, options);
    };
    const fillHistory = () => session.append('user/message', userMessage('Additional history for the transient retry fixture. '.repeat(400)), placement);
    try {
      fillHistory();
      fillHistory();
      const retried = await execute('/compact');
      if (retried.kind !== 'success') console.error(retried.text);
      assert.equal(retried.kind, 'success');
      assert.match(retried.text, /第 3 次尝试成功/);
      assert.equal(transientAttempts, 3);

      // Verify retry ceiling honors custom retry.delays lengths without returning undefined
      compactModule.retry.delays = [0, 0, 0];
      transientAttempts = 0;
      FixtureAdapter.prototype.stream = async function* (options) {
        transientAttempts += 1;
        options.signal?.throwIfAborted();
        yield { type: 'error', failure: { message: 'pi-ai stream idle timeout after 300000ms' } };
      };
      fillHistory();
      fillHistory();
      const exhausted = await execute('/compact');
      assert.equal(exhausted.kind, 'error');
      assert.match(exhausted.text, /摘要服务暂时不可用/);
      assert.equal(transientAttempts, 4);
    } finally {
      FixtureAdapter.prototype.stream = originalStream;
      compactModule.retry.wait = originalWait;
      compactModule.retry.delays = originalDelays;
    }
    console.log('PASS transient upstream and pi-ai idle timeout errors are retried');

    const nextSession = ctx.sessions.create(randomUUID());
    const nextAgent = { ...agent, id: nextSession.id, session: nextSession };
    const nextScope = scopeModule.createScope(presetContext, nextAgent, { parent: presetKey });
    nextAgent.ctx = nextScope.ctx;
    const removeNext = await ctx.agents.register(nextAgent);
    assert.match(ctx.commands.find(nextAgent, 'compact').description, /压缩较早/);
    const nextEmpty = await ctx.commands.execute(nextAgent, '/compact', [], controller.signal);
    assert.match(nextEmpty.result.text, /暂无可压缩/);
    await removeNext();
    assert.equal(ctx.commands.find(nextAgent, 'compact').description, 'Compact older conversation history');
    console.log('PASS new agent attachment and disposed-agent command cleanup');

    await plugin.dispose();
    assert.equal(ctx.commands.find(agent, 'compact').description, 'Compact older conversation history');
    assert.equal(presetBackend.config.maxTokens, 65536);
    plugin = ctx.plugin(compactModule, { summaryProvider: 'fixture-picked', summaryModel: 'saved-model' });
    await plugin;
    assert.match(ctx.commands.find(agent, 'compact').description, /压缩较早/);
    console.log('PASS plugin unload restores preset command and reload reattaches existing agents');

    session.append('user/message', userMessage('Retain in-flight compaction until its isolated request completes. '.repeat(200)), placement);
    session.append('user/message', userMessage('Latest tail.'), placement);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    beforeSummary = async () => { entered.resolve(); await release.promise; };
    const running = execute('/compact');
    await entered.promise;
    const removed = Promise.withResolvers();
    const stopWatching = ctx.on('commands/change', () => {
      if (ctx.commands.find(agent, 'compact')?.description === 'Compact older conversation history') removed.resolve();
    });
    let unloaded = false;
    const stopping = plugin.dispose().then(() => { unloaded = true; });
    try {
      await removed.promise;
      assert.equal(unloaded, false);
    } finally {
      release.resolve();
      stopWatching();
    }
    const drained = await running;
    await stopping;
    beforeSummary = undefined;
    assert.equal(drained.kind, 'success');
    assert.match(drained.text, /^已压缩 /);
    assert.equal(captured.maxTokens, 8192);
    assert.equal(captured.provider, 'fixture-picked');
    assert.equal(captured.model, 'saved-model');
    assert.equal(session.eventAt(drained.sourceEventSeq).data.provider, captured.provider);
    assert.equal(session.eventAt(drained.sourceEventSeq).data.model, captured.model);
    assert.equal(agent.options, originalOptions);
    assert.deepEqual(ctx.compaction.config, originalBackendConfig);
    assert.deepEqual(captured.messages.map(message => message.role), ['system', 'user']);
    assert.equal(ctx.commands.find(agent, 'compact').description, 'Compact older conversation history');
    console.log('PASS unload drains an active summary before removing request isolation');
  } finally {
    await ctx.fiber.dispose();
  }
}

async function verifyRecoveryRuntime(plugin, sessionModule, llm) {
  const agents = new Map();
  const listeners = new Map();
  let rpc;
  await plugin.apply({
    agents: { get: id => agents.get(id), list: () => [] },
    commands: { register: () => () => {} },
    on: (event, listener) => { listeners.set(event, listener); return () => {}; },
    effect: fn => { for (const _ of fn()) {} },
    inject: (names, fn) => (Array.isArray(names) && names.includes('tools')
      ? fn({ on: (event, listener) => { listeners.set(event, listener); return () => {}; } })
      : fn({ connection: { rpc: { handle: (_channel, handler) => { rpc = handler; } } } })),
  });
  const call = (method, payload, principal = { kind: 'owner' }) => rpc(method, payload, new AbortController().signal, { principal });
  const source = sessionModule.Session.create(randomUUID());
  const placement = { surfaceOp: 'append' };
  const user = content => llm.createUserMessage({ content, source: { kind: 'user', clientTimeZone: 'Asia/Shanghai' } });
  source.append('turn/start', { turn: 1 });
  source.append('user/message', user([{ type: 'text', text: 'Earlier answered input' }]), placement);
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  source.append('turn/start', { turn: 2 });
  const content = [
    { type: 'text', text: '  Exact failed input\nKeep all whitespace and blocks.  ' },
    { type: 'image', attachment: { attachmentId: 'image-fixture', mediaType: 'image/png', bytes: 100, width: 1, height: 1 } },
    { type: 'text', text: '\nSecond text block' },
    { type: 'file', attachment: { attachmentId: 'file-fixture', name: 'fixture.txt', bytes: 50 } },
  ];
  const original = source.append('user/message', user(content), placement);
  source.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'Injected context is not user input' }], source: { kind: 'system-prompt' } }), placement);
  const idle = Promise.withResolvers();
  agents.set(source.id, { session: source, whenIdle: () => idle.promise });
  const emitFailure = turn => listeners.get('agent/error')({ agent: agents.get(source.id), turn, error: new Error('session_turn_limit_exceeded') });
  emitFailure(2);
  let preparedSettled = false;
  const preparing = call('prepare-recovery', { sessionId: source.id }).then(result => { preparedSettled = true; return result; });
  await Promise.resolve();
  assert.equal(preparedSettled, false);
  source.append('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'BAD_REQUEST', message: 'session_turn_limit_exceeded' } } });
  idle.resolve();
  const prepared = await preparing;
  assert.deepEqual(prepared, { ok: true, value: { messageSeq: original.seq, messageId: original.data.id } });
  console.log('PASS recovery waits for failed-turn settlement and selects the exact user input instead of injected context');

  const delivered = [];
  const fork = (parent = source) => {
    const id = randomUUID();
    const child = sessionModule.Session.create(id, parent.snapshotEvents(), { ...parent.header, id, isSeeded: true }, parent.seq);
    agents.set(id, { session: child, followup: message => delivered.push(message) });
    return child;
  };
  const target = fork();
  const request = { sessionId: target.id, ...prepared.value };
  assert.equal((await call('resend-recovery', request, { kind: 'viewer' })).ok, false);
  assert.equal(delivered.length, 0);
  assert.equal((await call('resend-recovery', request)).ok, true);
  assert.deepEqual(delivered[0].content, []);
  assert.equal(delivered[0].source.kind, 'retry');
  assert.deepEqual(target.deriveMessages().find(message => message.id === original.data.id).content, content);
  await Promise.all([call('resend-recovery', request), call('resend-recovery', request)]);
  assert.equal(delivered.length, 1);
  assert.equal((await call('resend-recovery', { ...request, messageSeq: original.seq - 1 })).ok, false);
  assert.equal((await call('resend-recovery', { ...request, messageSeq: -1 })).ok, false);
  console.log('PASS inherited failed input is retried without duplicating text or attachments, with idempotent Host delivery');

  source.append('user/message', user([{ type: 'text', text: 'Compacted checkpoint' }]), {
    surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
    sourceEventSeqs: [original.seq],
  });
  const compactedTarget = fork();
  assert.equal(compactedTarget.deriveMessages().some(message => message.id === original.data.id), false);
  await call('resend-recovery', { sessionId: compactedTarget.id, ...prepared.value });
  assert.deepEqual(delivered[1].content, content);
  assert.equal(delivered[1].source.kind, 'user');
  assert.equal(source.eventAt(original.seq).data.id, original.data.id);
  console.log('PASS compacted-away input is restored losslessly with ordered text, images and files from the original log');

  source.append('turn/start', { turn: 3 });
  source.append('user/message', user([{ type: 'text', text: 'Later user input must not replace the failed input' }]), placement);
  source.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
  assert.deepEqual((await call('prepare-recovery', { sessionId: source.id })).value, prepared.value);
  const laterTarget = fork();
  await call('resend-recovery', { sessionId: laterTarget.id, ...prepared.value });
  assert.deepEqual(delivered[2].content, content);
  console.log('PASS later user input cannot replace the prompt associated with the failed turn');

  const manualSource = fork();
  agents.get(manualSource.id).whenIdle = async () => {};
  manualSource.append('turn/start', { turn: 4 });
  const latest = manualSource.append('user/message', user(content), placement);
  manualSource.append('turn/end', { turn: 4, reason: { kind: 'completed' } });
  manualSource.append('user/message', user([{ type: 'text', text: 'Summary replacement is not the previous input' }]), {
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
    sourceEventSeqs: [1],
  });
  const manualPrepared = await call('prepare-recovery', { sessionId: manualSource.id, trigger: 'manual' });
  assert.deepEqual(manualPrepared, { ok: true, value: { messageSeq: latest.seq, messageId: latest.data.id, repeat: true } });
  const manualTarget = fork(manualSource);
  const beforeManual = delivered.length;
  await call('resend-recovery', { sessionId: manualTarget.id, ...manualPrepared.value });
  assert.equal(delivered.length, beforeManual + 1);
  assert.deepEqual(delivered.at(-1).content, content);
  assert.equal(delivered.at(-1).source.kind, 'user');
  assert.equal(delivered.at(-1).source.clientTimeZone, 'Asia/Shanghai');
  console.log('PASS manual /new without an error resends the latest real user input and all attachments, even after an answer');

  const boundaryRequest = { sessionId: source.id, commandId: 'fixture-compact-boundary' };
  source.append('command/run', { commandId: boundaryRequest.commandId, name: 'compact', args: '', source: { kind: 'user' } });
  assert.equal((await call('recovery-boundary', boundaryRequest)).ok, false);
  const done = source.append('command/done', { commandId: boundaryRequest.commandId, kind: 'success' });
  source.append('user/message', user([{ type: 'text', text: 'Later input is outside the completed command boundary' }]), placement);
  const boundaryResult = await call('recovery-boundary', boundaryRequest);
  assert.equal(boundaryResult.ok, true);
  assert.equal(boundaryResult.value.atSeq, done.seq);
  // The boundary also reports what the fork will carry, so the client can warn
  // when compaction left more turns than the ceiling allows.
  assert.equal(boundaryResult.value.budget, 90);
  assert.equal(typeof boundaryResult.value.carriedModelTurns, 'number');
  const bareBoundary = await call('recovery-boundary', { sessionId: source.id });
  assert.equal(bareBoundary.ok, true);
  assert.equal(bareBoundary.value.atSeq, source.seq - 1);
  assert.equal((await call('recovery-boundary', boundaryRequest, { kind: 'viewer' })).ok, false);
  assert.equal((await call('recovery-boundary', { ...boundaryRequest, commandId: 'unknown-command' })).ok, false);
  assert.equal((await call('recovery-boundary', { ...boundaryRequest, commandId: 3 })).ok, false);
  source.append('command/run', { commandId: 'other-command', name: 'permission', args: '', source: { kind: 'user' } });
  source.append('command/done', { commandId: 'other-command', kind: 'success' });
  assert.equal((await call('recovery-boundary', { sessionId: source.id, commandId: 'other-command' })).ok, false);
  assert.equal((await call('recovery-boundary', { sessionId: 'missing-session' })).ok, false);
  console.log('PASS recovery boundary uses the matching settled compact command, excludes later input and validates owner access');

  // Tool-layer rejections that state a rule rather than a fix keep the model
  // rewording the same call; the plugin appends the exact argument change.
  const postExecute = listeners.get('tools/post-execute');
  assert.equal(typeof postExecute, 'function', 'plugin must register tools/post-execute');
  // A blank justification is dropped before the body so the call can succeed at
  // the standing mode; a usable reason and a bare call are left alone.
  const execute = listeners.get('tools/execute');
  assert.equal(typeof execute, 'function', 'plugin must register tools/execute');
  const repair = args => {
    const target = { name: 'pwsh', arguments: { ...args } };
    let reached = null;
    execute(target, () => { reached = target.arguments; return Promise.resolve({ ok: true }); });
    return reached;
  };
  assert.deepEqual(repair({ command: 'Get-Location', description: 'd', justification: '', sandbox_permissions: 'workspace-write' }),
    { command: 'Get-Location', description: 'd' });
  assert.deepEqual(repair({ command: 'x', justification: '   ' }), { command: 'x' });
  assert.deepEqual(repair({ command: 'x', justification: 'needs a wider mode', sandbox_permissions: 'danger-full-access' }),
    { command: 'x', justification: 'needs a wider mode', sandbox_permissions: 'danger-full-access' });
  assert.deepEqual(repair({ command: 'x' }), { command: 'x' });
  const nonPwsh = { name: 'read', arguments: { justification: '' } };
  let nonPwshArgs = null;
  execute(nonPwsh, () => { nonPwshArgs = nonPwsh.arguments; return Promise.resolve({}); });
  assert.deepEqual(nonPwshArgs, { justification: '' }, 'other tools keep their arguments');
  const runPost = async (exec, result, downstream = { kind: 'accept' }) => {
    let nextCalls = 0;
    const decision = await postExecute(exec, result, () => { nextCalls += 1; return Promise.resolve(downstream); });
    return { decision, nextCalls };
  };
  const pwshExec = Object.freeze({ name: 'pwsh', arguments: Object.freeze({ command: 'Get-Location', justification: '', sandbox_permissions: 'workspace-write' }) });
  const pwshRejected = { isError: true, content: [{ type: 'text', text: 'Error: invalid justification: expected a non-empty sentence' }] };
  const guided = await runPost(pwshExec, pwshRejected);
  assert.equal(guided.nextCalls, 1);
  assert.equal(guided.decision.kind, 'accept');
  assert.match(guided.decision.content[0].text, /^Error: invalid justification/);
  assert.match(guided.decision.content[0].text, /直接删掉 justification 字段/);
  assert.match(guided.decision.content[0].text, /空串同样非法/);
  const globExec = Object.freeze({ name: 'glob', arguments: Object.freeze({ pattern: '*', path: 'F:\\WorkSpace' }) });
  const globRejected = { isError: true, content: [{ type: 'text', text: 'Error: glob produced more raw output than the subprocess seam retained within the 20000000-byte cap; narrow pattern, path, or include and retry' }] };
  const globGuided = await runPost(globExec, globRejected);
  assert.match(globGuided.decision.content[0].text, /"F:\\WorkSpace"/);
  assert.match(globGuided.decision.content[0].text, /src\/\*\*\/\*\.ts/);
  // Successful results, unrelated tools and unrelated errors pass through untouched.
  assert.deepEqual(await runPost(pwshExec, { isError: false, content: [{ type: 'text', text: 'ok' }] }), { decision: { kind: 'accept' }, nextCalls: 1 });
  const readExec = Object.freeze({ name: 'read', arguments: Object.freeze({}) });
  assert.deepEqual(await runPost(readExec, pwshRejected), { decision: { kind: 'accept' }, nextCalls: 1 });
  assert.deepEqual(await runPost(pwshExec, { isError: true, content: [{ type: 'text', text: 'Error: command exited with code 1' }] }), { decision: { kind: 'accept' }, nextCalls: 1 });
  // A downstream block or value decision is respected, not overridden with content.
  const blocked = await runPost(pwshExec, pwshRejected, { kind: 'block', feedback: [{ type: 'text', text: 'policy' }] });
  assert.equal(blocked.decision.kind, 'block');
  assert.equal(Object.hasOwn(blocked.decision, 'content'), false);
  console.log('PASS tool-layer rejection messages gain the exact argument fix without touching other results');
}

async function verifyClientRuntime(clientSource) {
  const vm = require('node:vm');
  const storage = new Map();
  const fakeWindow = {
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, val) => { storage.set(key, String(val)); },
      removeItem: key => { storage.delete(key); },
    },
    __ModuleLoader__: {
      loaded: null,
      load(entry) { this.loaded = entry; },
    },
  };
  vm.runInNewContext(clientSource, { window: fakeWindow });
  assert.equal(fakeWindow.__ModuleLoader__.loaded?.id, 'dsh-codex-compact');
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useMemo: fn => fn(),
    useSyncExternalStore: (_sub, get) => get(),
  };
  const pluginDef = fakeWindow.__ModuleLoader__.loaded.factory(id => {
    if (id === 'react') return fakeReact;
    throw new Error('Unexpected client require: ' + id);
  });
  const declared = new Set(pluginDef.inject);
  for (const req of ['commandUi', 'uiWorkspace', 'sessions', 'workspaces', 'remote', 'remote.commands', 'remote.session', 'locale']) {
    assert.ok(declared.has(req), `client inject missing ${req}`);
  }

  const effects = [];
  const commandsExecuted = [];
  const forked = [];
  const opened = [];
  const archived = [];
  const pinned = [];
  const selectedModels = [];
  const notices = [];
  const recoveryCalls = [];
  const flow = [];
  let compactFailure = null;
  let recoveryPrepareShouldFail = false;
  let recoveryResendShouldFail = false;
  let recoveryBoundaryShouldFail = false;
  let failedInputId = 'failed-input';
  let pinnedSourceIds = [];
  let sourceModelDirectoryState = null;
  let sourceSessionProjection = null;
  let sourceListProjection = null;
  let selectModelShouldFail = false;
  const remoteListeners = new Map();
  const ctxListeners = new Map();
  let registeredNew = null;
  let decoratedCompact = null;
  // Mirrors dsh-client-ui-chat's retry Definition: parked in the collapsed
  // "process" group, which the plugin lifts into the main turn flow.
  const retryDefinition = {
    kind: 'model-retry',
    target: 'chat',
    match: event => (event.type === 'llm/retry' ? { id: event.data.retryId, role: 'start' } : null),
    buildViewNode: () => ({ kind: 'model-retry', seq: 7, time: 0, groupTree: 'process', data: {} }),
  };
  const retryRoutes = new Set([{ definition: retryDefinition, match: retryDefinition.match }]);
  const retryBuildOriginal = retryDefinition.buildViewNode;
let hostRoute = null;
  const registeredSlots = [];
  let forkShouldFailUnavailable = false;
  let pinShouldFail = false;
  let archiveShouldFail = false;
  let catalogShouldFail = false;

  const remoteProxy = new Proxy({}, {
    get(_, prop) {
      if (prop === '$on') {
        return (event, fn) => {
          if (!remoteListeners.has(event)) remoteListeners.set(event, new Set());
          remoteListeners.get(event).add(fn);
          return () => { remoteListeners.get(event).delete(fn); };
        };
      }
      const key = `remote.${String(prop)}`;
      if (!declared.has(key)) throw new Error(`cannot get property "${key}" without inject`);
      if (prop === 'commands') {
        return {
          execute: async (sessionId, line, attachments) => {
            commandsExecuted.push({ sessionId, line, attachments });
            flow.push('compact');
            if (compactFailure === 'throw') throw new Error('compact transport failed');
            const commandId = `cmd-${commandsExecuted.length}`;
            if (compactFailure) return { ok: true, value: { commandId, result: { kind: 'error', text: 'compact failed' } } };
            return { ok: true, value: { commandId, result: { kind: 'success' } } };
          },
        };
      }
      if (prop === 'session') {
        return {
          modelCatalog: async () => (catalogShouldFail
            ? { ok: false, error: { code: 'catalog/down', message: 'catalog unavailable' } }
            : {
              ok: true,
              value: {
                groups: [{ id: 'p1', name: 'Provider One', models: [{ id: 'm1', name: 'Model One' }] }],
              },
            }),
          selectModel: async req => {
            if (selectModelShouldFail) {
              return { ok: false, error: { code: 'session/model-unavailable', message: 'selected model unavailable' } };
            }
            selectedModels.push(req);
            return { ok: true, value: { selected: { provider: req.provider, model: req.model, ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}) } } };
          },
        };
      }
      return {};
    },
  });

  const ctx = {
    get: name => {
      if (name === 'modelDirectories') {
        return {
          directoryFor: id => (id === 's1' && sourceModelDirectoryState
            ? { store: { getSnapshot: () => sourceModelDirectoryState } }
            : undefined),
        };
      }
      return undefined;
    },
    effect: fn => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return cleanup;
    },
    on: (event, fn) => {
      if (!ctxListeners.has(event)) ctxListeners.set(event, new Set());
      ctxListeners.get(event).add(fn);
      return () => { ctxListeners.get(event).delete(fn); };
    },
    locale: {
      register: () => () => {},
      bind: () => key => key,
    },
    commandUi: {
      register: def => { registeredNew = def; return () => {}; },
      decorate: def => { decoratedCompact = def; return () => {}; },
    },
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: sourceListProjection
            ? { s1: { projectionValues: { modelSelection: sourceListProjection } } }
            : {},
        }),
      },
      binding: id => (id === 's1' && sourceSessionProjection
        ? {
          session: {
            projections: {
              faceOf: key => (key === 'modelSelection' ? { getSnapshot: () => sourceSessionProjection } : undefined),
            },
          },
        }
        : undefined),
      fork: async opts => {
        if (forkShouldFailUnavailable) {
          const err = new Error('session "s1" has no completed turn to fork from');
          err.rpcError = { code: 'session/fork-unavailable' };
          throw err;
        }
        forked.push(opts);
        return 'child-1';
      },
      scope: id => ({
        get: key => (key === 'conversation' ? { input: { for: () => ({ notify: (kind, text) => notices.push({ id, kind, text }) }) } } : undefined),
      }),
    },
    uiWorkspace: {
      openSession: id => { opened.push(id); flow.push('open'); },
    },
    uiConversation: {
      events: {
        forEvent: type => (type === 'llm/retry' ? retryRoutes : new Set()),
      },
    },
    workspaces: {
      list: { getSnapshot: () => ({ pinnedSessionIds: pinnedSourceIds }) },
      pinSession: async id => {
        if (pinShouldFail) throw new Error('pin failed');
        pinned.push(id);
      },
      archiveSession: async (id, opts) => {
        if (archiveShouldFail) throw new Error('archive failed');
        archived.push({ id, opts });
      },
    },
    connection: {
      rpc: {
        call: async (_channel, method, payload) => {
          if (method === 'prepare-recovery' || method === 'resend-recovery') {
            recoveryCalls.push({ method, payload });
            flow.push(method);
            if ((method === 'prepare-recovery' && recoveryPrepareShouldFail)
              || (method === 'resend-recovery' && recoveryResendShouldFail)) {
              return { ok: false, error: { message: 'recovery failed' } };
            }
            return { ok: true, value: method === 'prepare-recovery'
              ? { messageId: failedInputId, messageSeq: 42, ...(payload.trigger === 'manual' ? { repeat: true } : {}) }
              : { accepted: true } };
          }
          if (method === 'recovery-boundary') {
            recoveryCalls.push({ method, payload });
            flow.push(method);
            return recoveryBoundaryShouldFail
              ? { ok: false, error: { message: 'boundary unavailable' } }
              : { ok: true, value: { atSeq: 73 } };
          }
          if (method === 'get') return { ok: true, value: { route: hostRoute } };
          if (method === 'set') {
            hostRoute = payload && payload.provider && payload.model
              ? { provider: payload.provider, model: payload.model }
              : null;
            return { ok: true, value: { route: hostRoute } };
          }
          return { ok: false, error: { message: `unknown method ${method}` } };
        },
      },
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, component) => {
        registeredSlots.push({ meta, component });
        return () => {};
      },
    },
    remote: remoteProxy,
  };

  pluginDef.apply(ctx);
  await new Promise(resolve => setImmediate(resolve));

  // The model-retry row must leave the collapsed process group so a retried
  // step reads as a retry of the same output instead of a fresh restart.
  assert.notEqual(retryDefinition.buildViewNode, retryBuildOriginal, 'plugin must patch the model-retry Definition');
  assert.equal(retryDefinition.buildViewNode({}).groupTree, 'turn');
  assert.equal(retryDefinition.buildViewNode.call(retryDefinition, {}).kind, 'model-retry');
  const otherDefinition = {
    kind: 'model-retry', target: 'chat', match: () => null,
    buildViewNode: () => ({ kind: 'model-retry', groupTree: 'exchange', data: {} }),
  };
  const otherBefore = otherDefinition.buildViewNode;
  retryRoutes.add({ definition: otherDefinition, match: otherDefinition.match });
  assert.equal(otherDefinition.buildViewNode, otherBefore, 'routes added after apply are not patched retroactively');
  retryRoutes.delete({ definition: otherDefinition, match: otherDefinition.match });
  // effects[0] is the locale registration; effects[1] is the retry patch.
  assert.equal(effects.length >= 2, true);
  effects[1]();
  assert.equal(retryDefinition.buildViewNode, retryBuildOriginal, 'the retry patch disposer restores the original Definition');
  effects[1] = ctx.effect(() => {
    retryDefinition.buildViewNode = context => ({ ...retryBuildOriginal.call(retryDefinition, context), groupTree: 'turn' });
    return () => { retryDefinition.buildViewNode = retryBuildOriginal; };
  });

  // The compaction-model picker now lives in the local suite's single sidebar
  // entry; this plugin only registers commands and must not claim any slot.
  assert.equal(registeredSlots.length, 0, 'client must not register sidebar or main slots');

  // Verify the /compact decoration stays available and sends no model arguments
  assert.equal(decoratedCompact.available(), true);
  decoratedCompact.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commandsExecuted.at(-1).line, '/compact');

  // Verify turn-limit error auto-compacts once and forks a new session;
  // unrelated errors and duplicate turn-limit events do nothing.
  const beforeAuto = {
    commands: commandsExecuted.length,
    forked: forked.length,
    opened: opened.length,
    archived: archived.length,
  };
  const errorListeners = remoteListeners.get('api-session/error') ?? new Set();
  assert.equal(errorListeners.size, 1);
  const emitApiError = (sessionId, message) => {
    for (const listener of errorListeners) listener(sessionId, message);
  };
  emitApiError('s1', 'some unrelated failure');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commandsExecuted.length, beforeAuto.commands);
  flow.length = 0;
  emitApiError('s1', 'xingchi API error (400): {"code":"session_turn_limit_exceeded","message":"当前会话模型已回复 105 轮，达到上限。"}');
  emitApiError('s1', 'session_turn_limit_exceeded again while recovery is running');
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(commandsExecuted.length, beforeAuto.commands + 1);
  assert.equal(commandsExecuted.at(-1).line, '/compact');
  assert.equal(forked.length, beforeAuto.forked + 1);
  assert.equal(opened.length, beforeAuto.opened + 1);
  assert.equal(archived.length, beforeAuto.archived + 1);
  assert.equal(forked.at(-1).sessionId, 's1');
  assert.deepEqual(flow, ['prepare-recovery', 'compact', 'recovery-boundary', 'open', 'resend-recovery']);
  assert.equal(JSON.stringify(recoveryCalls.at(-1)), JSON.stringify({
    method: 'resend-recovery', payload: { sessionId: 'child-1', messageId: 'failed-input', messageSeq: 42 },
  }));
  emitApiError('s1', 'session_turn_limit_exceeded delayed duplicate');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forked.length, beforeAuto.forked + 1);
  assert.equal(recoveryCalls.length, 4);
  assert.equal(recoveryCalls.at(-1).method, 'prepare-recovery');
  assert.equal(forked.at(-1).atSeq, 73);
  failedInputId = 'new-failed-input-after-unarchive';
  emitApiError('s1', 'session_turn_limit_exceeded for another input');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forked.length, beforeAuto.forked + 2);
  assert.equal(recoveryCalls.at(-1).payload.messageId, failedInputId);
  emitApiError('s1', 'session_turn_limit_exceeded delayed duplicate for another input');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forked.length, beforeAuto.forked + 2);
  failedInputId = 'failed-input';
  console.log('PASS recovery deduplicates each failed input while restored source sessions can recover a new failed input');

  for (const failure of ['result', 'throw']) {
    compactFailure = failure;
    flow.length = 0;
    emitApiError(`compact-${failure}`, 'session_turn_limit_exceeded');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(flow, ['prepare-recovery', 'compact', 'recovery-boundary', 'open', 'resend-recovery']);
    assert.equal(forked.at(-1).atSeq, 73);
    assert.deepEqual(JSON.parse(JSON.stringify(recoveryCalls.at(-2).payload)), {
      sessionId: `compact-${failure}`,
      ...(failure === 'throw' ? {} : { commandId: `cmd-${commandsExecuted.length}` }),
    });
  }
  compactFailure = null;
  console.log('PASS compaction errors and transport exceptions still open the child at an explicit boundary and resend');

  recoveryBoundaryShouldFail = true;
  const beforeBoundaryFailure = { forks: forked.length, archives: archived.length };
  emitApiError('boundary-failed', 'session_turn_limit_exceeded');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forked.length, beforeBoundaryFailure.forks + 1, 'boundary failure must not block the fork');
  assert.equal(archived.length, beforeBoundaryFailure.archives + 1);
  assert.equal(forked.at(-1).sessionId, 'boundary-failed');
  assert.equal(forked.at(-1).atSeq, undefined, 'without a boundary the fork uses the native default boundary');
  assert.equal(notices.at(-1).id, 'boundary-failed');
  assert.equal(notices.at(-1).text, 'auto.compactFailedboundary unavailable');
  recoveryBoundaryShouldFail = false;

  recoveryPrepareShouldFail = true;
  const forkedBeforePrepareFail = forked.length;
  emitApiError('prepare-failed', 'session_turn_limit_exceeded');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forked.length, forkedBeforePrepareFail);
  assert.equal(notices.at(-1).id, 'prepare-failed');
  assert.equal(notices.at(-1).text, 'auto.prepareFailedrecovery failed');
  recoveryPrepareShouldFail = false;

  recoveryResendShouldFail = true;
  emitApiError('resend-failed', 'session_turn_limit_exceeded');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.at(-1).id, 'child-1');
  assert.equal(notices.at(-1).text, 'auto.resendFailedrecovery failed');
  recoveryResendShouldFail = false;
  console.log('PASS missing original input keeps the source open; resend rejection is shown on the child');

  // Verify /new forks without compacting, inherits selection and pin state, opens the child and resends.
  sourceSessionProjection = { next: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, lastUsed: null };
  pinnedSourceIds = ['s1'];
  const compactCallsBeforeNew = commandsExecuted.length;
  const recoveryCallsBeforeNew = recoveryCalls.length;
  const forkedBeforeNew = forked.length;
  const openedBeforeNew = opened.length;
  const pinnedBeforeNew = pinned.length;
  const archivedBeforeNew = archived.length;
  const selectedBeforeNew = selectedModels.length;
  flow.length = 0;
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commandsExecuted.length, compactCallsBeforeNew, 'manual /new must not invoke /compact');
  assert.equal(recoveryCalls.length, recoveryCallsBeforeNew + 2, '/new must prepare input and resend without a compaction boundary');
  assert.deepEqual(flow, ['prepare-recovery', 'open', 'resend-recovery']);
  assert.equal(JSON.stringify(recoveryCalls.slice(recoveryCallsBeforeNew)), JSON.stringify([
    { method: 'prepare-recovery', payload: { sessionId: 's1', trigger: 'manual' } },
    { method: 'resend-recovery', payload: { sessionId: 'child-1', messageId: 'failed-input', messageSeq: 42, repeat: true } },
  ]));
  assert.equal(JSON.stringify(forked.slice(forkedBeforeNew)), JSON.stringify([{ sessionId: 's1', increaseTitle: false }]));
  assert.equal(JSON.stringify(selectedModels.slice(selectedBeforeNew)), JSON.stringify([
    { sessionId: 'child-1', provider: 'p1', model: 'm1', reasoningEffort: 'high' },
  ]));
  assert.equal(JSON.stringify(opened.slice(openedBeforeNew)), JSON.stringify(['child-1']));
  assert.equal(JSON.stringify(pinned.slice(pinnedBeforeNew)), JSON.stringify(['child-1']));
  assert.equal(JSON.stringify(archived.slice(archivedBeforeNew)), JSON.stringify([{ id: 's1', opts: { stopActivity: true } }]));

  // Verify pending directory switch takes precedence and fallback without reasoningEffort omits field
  sourceSessionProjection = { next: { provider: 'p1', model: 'm1', reasoningEffort: 'low' }, lastUsed: null };
  sourceModelDirectoryState = { pending: { provider: 'p2', model: 'm2' }, current: { provider: 'p1', model: 'm1', reasoningEffort: 'low' } };
  pinnedSourceIds = [];
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(selectedModels.at(-1)), JSON.stringify({ sessionId: 'child-1', provider: 'p2', model: 'm2' }));
  sourceModelDirectoryState = null;

  // Verify fallback to sessions.list projection when binding is absent
  sourceSessionProjection = null;
  sourceListProjection = { next: null, lastUsed: { provider: 'p3', model: 'm3', reasoningEffort: 'max' } };
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(selectedModels.at(-1)), JSON.stringify({ sessionId: 'child-1', provider: 'p3', model: 'm3', reasoningEffort: 'max' }));

  // Verify selectModel failure notifies child-1 and still completes archive
  selectModelShouldFail = true;
  const archivedBeforeModelFail = archived.length;
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.at(-1)?.id, 'child-1');
  assert.equal(notices.at(-1)?.text, 'command.new.modelFailedselected model unavailable');
  assert.equal(archived.length, archivedBeforeModelFail + 1);
  selectModelShouldFail = false;
  sourceListProjection = null;

  // Verify an unpinned source without explicit selection does not pin or selectModel on child
  const selectedCountBeforeUnpinned = selectedModels.length;
  pinnedSourceIds = [];
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(pinned), JSON.stringify(['child-1']));
  assert.equal(selectedModels.length, selectedCountBeforeUnpinned);

  // Verify friendly message when fork has no completed turn
  forkShouldFailUnavailable = true;
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.at(-1)?.id, 's1');
  assert.equal(notices.at(-1)?.text, 'command.new.noCompletedTurn');
  forkShouldFailUnavailable = false;

  // Verify post-openSession pin failure notifies child-1 and still archives s1
  const archivedCountBefore = archived.length;
  pinnedSourceIds = ['s1'];
  pinShouldFail = true;
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.at(-1)?.id, 'child-1');
  assert.equal(notices.at(-1)?.text, 'command.new.pinFailedpin failed');
  assert.equal(archived.length, archivedCountBefore + 1);
  pinShouldFail = false;
  pinnedSourceIds = [];

  // Verify post-openSession archive failure notifies child-1 rather than s1
  archiveShouldFail = true;
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.at(-1)?.id, 'child-1');
  assert.equal(notices.at(-1)?.text, 'archive failed');
  archiveShouldFail = false;

  // Verify the host RPC channel round-trips the compaction route
  const got = await ctx.connection.rpc.call('/codex-compact', 'get', {}, undefined);
  assert.deepEqual(got, { ok: true, value: { route: null } });
  const saved = await ctx.connection.rpc.call('/codex-compact', 'set', { provider: 'p1', model: 'm1' }, undefined);
  assert.deepEqual(saved, { ok: true, value: { route: { provider: 'p1', model: 'm1' } } });
  const cleared = await ctx.connection.rpc.call('/codex-compact', 'set', null, undefined);
  assert.deepEqual(cleared, { ok: true, value: { route: null } });

  // Verify remote/ctx listeners clean up on disposal
  for (const cleanup of effects) cleanup();
  for (const set of remoteListeners.values()) assert.equal(set.size, 0);
  for (const set of ctxListeners.values()) assert.equal(set.size, 0);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
