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
  assert.match(hostSource, /pendingOverrides/);
  assert.match(hostSource, /isolated\.add\(effective\)/);
  assert.match(hostSource, /arg\.slice\(0, at\)/);
  console.log('PASS bundle manifest, patch, locales, client panel/store/decorate runtime and self-contained icon');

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
  let summaries = 0;
  let captured;
  class FixtureAdapter extends llmModule.LlmAdapter {
    async *stream(options) {
      options.signal?.throwIfAborted();
      if (options.messages.some(message => message.role === 'assistant')) throw new Error('session_turn_limit_exceeded');
      captured = options;
      summaries += 1;
      yield { type: 'text-delta', index: 0, text: 'Goal: implement fixture. Next: run verification.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  let beforeSummary;
  class TestEngine extends basicModule.BasicCompactionEngine {
    async summarize(...args) {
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
  ctx.llm.registerAdapter(['fixture'], new FixtureAdapter());
  await ctx.plugin(TestEngine, backend.config);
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
        if (busy) throw new Error('fixture agent is busy');
        busy = true;
        return Promise.resolve().then(() => task(new AbortController().signal)).finally(() => { busy = false; });
      },
    };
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
    const old = session.append('user/message', userMessage('Requested work and implementation notes. '.repeat(400)), placement);
    session.append('user/message', userMessage('Verified decisions and pending work. '.repeat(400)), placement);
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
    assert.match(JSON.stringify(isolated.messages), /Earlier work/);
    assert.match(JSON.stringify(isolated.messages), /Tool output/);
    assert.match(JSON.stringify(isolated.messages), /call-a/);
    assert.match(JSON.stringify(isolated.messages), /call-b/);
    assert.match(JSON.stringify(isolated.messages), /\[image omitted for compaction/);
    const truncated = compactModule.isolatedSummaryRequest({
      purpose: 'compaction', provider: 'fixture', model: 'offline', sessionId: session.id,
      signal: controller.signal, tools: [], toolHistory: {},
      messages: [llmModule.createSystemMessage('System'),
        { role: 'user', content: [{ type: 'text', text: 'KEEP-TAIL ' + 'X'.repeat(200000) }] },
        { role: 'user', content: [{ type: 'text', text: 'Summarize only' }] }],
    }, { transcriptChars: 1000, messageChars: 500 });
    assert.ok(JSON.stringify(truncated.messages).length < 5000);
    assert.match(JSON.stringify(truncated.messages), /truncated for compaction/);
    assert.match(JSON.stringify(truncated.messages), /KEEP-TAIL/);
    const result = await execute('/compact');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /^已压缩 /);
    assert.equal(summaries, 1);
    assert.equal(captured.maxTokens, 8192);
    assert.equal(events.find(event => event.seq === result.sourceEventSeq).data.maxTokens, 8192);
    assert.notEqual(captured.sessionId, session.id);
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
    console.log(`PASS real native transaction, preserved system/tail and original log, replay: ${before} -> ${after} estimated tokens`);

    session.append('user/message', userMessage('A second span to summarize with an explicit model override. '.repeat(300)), placement);
    const beforeOverrideSummaries = summaries;
    const overridden = await execute('/compact provider:fixture model:chosen-model');
    assert.equal(overridden.kind, 'success');
    assert.equal(summaries, beforeOverrideSummaries + 1);
    assert.equal(captured.provider, 'fixture');
    assert.equal(captured.model, 'chosen-model');
    assert.equal(JSON.stringify(captured.messages).match(/<conversation-transcript>/g)?.length, 1);
    console.log('PASS explicit summary model override routes once without double-wrapping');

    const aborted = new AbortController();
    aborted.abort(new Error('fixture cancellation'));
    await assert.rejects(ctx.commands.execute(agent, '/compact', [], aborted.signal), /fixture cancellation/);
    assert.equal(summaries, 2);
    console.log('PASS cancelled invocation does not summarize');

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
    plugin = ctx.plugin(compactModule, {});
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
    assert.deepEqual(captured.messages.map(message => message.role), ['system', 'user']);
    assert.equal(ctx.commands.find(agent, 'compact').description, 'Compact older conversation history');
    console.log('PASS unload drains an active summary before removing request isolation');
  } finally {
    await ctx.fiber.dispose();
  }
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
  for (const req of ['commandUi', 'uiWorkspace', 'sessions', 'workspaces', 'remote', 'remote.commands', 'remote.session', 'slots', 'locale']) {
    assert.ok(declared.has(req), `client inject missing ${req}`);
  }

  const effects = [];
  const commandsExecuted = [];
  const forked = [];
  const opened = [];
  const archived = [];
  const pinned = [];
  const notices = [];
  let pinnedSourceIds = [];
  const remoteListeners = new Map();
  const ctxListeners = new Map();
  let registeredNew = null;
  let decoratedCompact = null;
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
            return { ok: true, value: { result: { kind: 'success' } } };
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
        };
      }
      return {};
    },
  });

  const ctx = {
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
      openSession: id => opened.push(id),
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

  const mainSlot = registeredSlots.find(s => s.meta.name === 'main');
  const sidebarSlot = registeredSlots.find(s => s.meta.name === 'sidebar.panellist');
  assert.ok(mainSlot && sidebarSlot, 'expected both main and sidebar.panellist slots');
  const panelProps = mainSlot.meta.inject();
  let storeNotified = 0;
  const unsubStore = panelProps.store.subscribe(() => { storeNotified += 1; });
  assert.equal(panelProps.store.getSnapshot().status, 'ready');
  assert.equal(panelProps.store.getSnapshot().models.groups[0].models[0].id, 'm1');
  assert.equal(decoratedCompact.available(), true);

  panelProps.onSelect({ provider: 'p1', model: 'm1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(storeNotified >= 1);
  assert.deepEqual({ ...panelProps.store.getSnapshot().selected }, { provider: 'p1', model: 'm1' });
  assert.equal(decoratedCompact.available(), true);

  // Verify panel component renders cleanly with fakeReact
  const rendered = mainSlot.component({ ...panelProps });
  assert.equal(rendered.type, 'div');

  // Verify direct /compact decoration executes with selected model
  decoratedCompact.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commandsExecuted.at(-1).line, '/compact');

  // Verify /new uses selected model, forks without title suffix, opens child,
  // inherits the source pin state, and archives source.
  pinnedSourceIds = ['s1'];
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commandsExecuted.at(-1).line, '/compact');
  assert.equal(JSON.stringify(forked), JSON.stringify([{ sessionId: 's1', increaseTitle: false }]));
  assert.equal(JSON.stringify(opened), JSON.stringify(['child-1']));
  assert.equal(JSON.stringify(pinned), JSON.stringify(['child-1']));
  assert.equal(JSON.stringify(archived), JSON.stringify([{ id: 's1', opts: { stopActivity: true } }]));

  // Verify an unpinned source does not pin the child
  pinnedSourceIds = [];
  registeredNew.ui.run({ sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(pinned), JSON.stringify(['child-1']));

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

  // Verify catalog failure enters error state and recovers via onReload
  catalogShouldFail = true;
  panelProps.onReload();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panelProps.store.getSnapshot().status, 'error');
  assert.equal(panelProps.store.getSnapshot().error, 'catalog unavailable');
  catalogShouldFail = false;
  panelProps.onReload();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panelProps.store.getSnapshot().status, 'ready');

  // Verify clearing selection restores default behavior but /compact stays available
  panelProps.onSelect(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panelProps.store.getSnapshot().selected, null);
  assert.equal(decoratedCompact.available(), true);
  unsubStore();

  // Verify remote/ctx listeners clean up on disposal
  for (const cleanup of effects) cleanup();
  for (const set of remoteListeners.values()) assert.equal(set.size, 0);
  for (const set of ctxListeners.values()) assert.equal(set.size, 0);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
