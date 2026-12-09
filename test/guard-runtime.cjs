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
  const [{ createGuardState }, plugin, { Context }, sessions, llm, commands, agents, scope, basic, meter, projections] = await Promise.all([
    loadLocal('guard-state.js'), loadLocal('index.js'),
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
      } else {
        yield { type: 'text-delta', index: 0, text: 'Offline response.' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  }
  try {
    // Settings keep only the provider list; learned budget entries from the
    // retired history packer must not survive in the document.
    const file = path.join(directory, 'state-unit.json');
    await fs.writeFile(file, JSON.stringify({
      version: 1,
      settings: { maxTurns: 15, maxModelTurns: 15, providers: ['xingchi-fixture'] },
      entries: [{ scope: 'a'.repeat(64), metric: 'model', limit: 10, observedAt: Date.now() }],
    }), 'utf8');
    const restored = await createGuardState(file, {});
    assert.deepEqual(restored.settings, { providers: ['xingchi-fixture'] });
    assert.deepEqual((await createGuardState(
      path.join(directory, 'absent.json'), {},
    )).settings, { providers: ['xingchi'] });
    await restored.configure({ providers: ['xingchi', 'xingchi', 'other'], maxTurns: 99 });
    assert.deepEqual(restored.settings, { providers: ['xingchi', 'other'] });
    const written = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(written, /maxTurns|maxModelTurns|entries|scope/, 'the rewritten document drops retired fields');
    assert.match(written, /"providers"/);
    console.log('PASS guard settings keep only the provider list and drop retired learned-budget fields');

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
    assert.match(descriptor.input.hint, /providers:xingchi/);
    const call = (method, payload, kind = 'owner') => rpc(method, payload, signal, { principal: { kind } });
    assert.equal((await call('get-guard', {}, 'viewer')).ok, false);
    // Retired budget options are rejected instead of silently accepted.
    assert.equal((await call('set-guard', { maxTurns: 1 })).ok, false);
    assert.equal((await call('set-guard', { madeUpOption: 4 })).ok, false);
    assert.equal((await call('set-guard', { providers: ['xingchi-fixture'] })).ok, true);
    const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
    for (let index = 0; index < 30; index += 1) {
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
    // The request body is forwarded untouched: no history rewriting at all.
    assert.equal(sent[0].messages, options.messages, 'messages must be forwarded unmodified');
    assert.deepEqual(session.snapshotEvents(), original);
    assert.equal(sent[0].messages.at(-1).content[0].text, 'CURRENT-REQUEST-WHITESPACE  \n');
    assert.equal(ctx.sessions.list().length, 1);
    const status = await call('get-guard', { sessionId: session.id });
    assert.equal(status.ok, true);
    assert.equal(status.value.lastRequest.upstreamSessionId, firstRotatedId);
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.length, 2, 'the same local session reuses its rotated upstream id');
    assert.equal(sent[1].sessionId, firstRotatedId);
    assert.equal((await ctx.commands.execute(agent, '/turn-guard', [], signal)).result.kind, 'success');
    assert.equal((await ctx.commands.execute(agent, '/turn-guard maxModelTurns:1', [], signal)).result.kind, 'error');
    assert.equal((await ctx.commands.execute(agent, '/turn-guard providers:xingchi-fixture', [], signal)).result.kind, 'success');
    for await (const _ of ctx.llm.stream({ ...options, provider: 'other-fixture' })) {}
    assert.equal(sent.at(-1).sessionId, session.id, 'unmatched providers keep the real session id');
    rejectTurnLimit = true;
    const failedId = firstRotatedId;
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).sessionId, failedId, 'the failing request still carries the current rotated id');
    assert.equal((await call('get-guard', { sessionId: session.id })).value.lastRequest.rotationFailures, 1,
      'a turn-limit failure invalidates the rotated id');
    for await (const _ of ctx.llm.stream(options)) {}
    assert.notEqual(sent.at(-1).sessionId, failedId, 'the next request uses a fresh rotated id');
    assert.match(sent.at(-1).sessionId, /^rot-[0-9a-f]{24}$/);
    // A rotated id must never be permanently disabled: repeated turn-limit
    // failures each retire one id, and the next request always mints another.
    rejectTurnLimit = true;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      for await (const _ of ctx.llm.stream(options)) {}
    }
    rejectTurnLimit = false;
    for await (const _ of ctx.llm.stream(options)) {}
    assert.match(sent.at(-1).sessionId, /^rot-[0-9a-f]{24}$/,
      'rotation survives more turn-limit failures than the retired-id limit');
    const afterFailures = sent.at(-1).sessionId;
    for await (const _ of ctx.llm.stream(options)) {}
    assert.equal(sent.at(-1).sessionId, afterFailures, 'the recovered id is reused, not re-minted per request');
    const cache = await fs.readFile(path.join(directory, 'dsh-codex-turn-guard.json'), 'utf8');
    assert.doesNotMatch(cache, /CURRENT-REQUEST|ASSISTANT-|USER-/);
    assert.equal((await ctx.commands.execute(agent, '/turn-guard reset', [], signal)).result.kind, 'success');
    assert.deepEqual((await call('get-guard', {})).value.settings, { providers: ['xingchi'] });
    console.log('PASS installed LlmRuntime rotates the upstream id, forwards messages untouched and exposes settings');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
