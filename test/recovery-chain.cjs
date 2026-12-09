const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyRecoveryChain() {
  const root = path.resolve(__dirname, '..');
  const loadLocal = name => import(pathToFileURL(path.join(root, name)).href);
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })).href);
  const [{ Context }, plugin, sessions, llm, commands, agents, scope, basic, meter, projections] = await Promise.all([
    load('@deepseek-ai/cordis'), loadLocal('index.js'),
    load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-commands'), load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-compaction-basic'),
    load('@deepseek-ai/dsh-token-meter'), load('@deepseek-ai/dsh-session-projection'),
  ]);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-recovery-chain-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const signal = new AbortController().signal;
  let rpc;
  class Adapter extends llm.LlmAdapter {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  try {
    await ctx.plugin(sessions.SessionStore);
    await ctx.plugin(projections.SessionProjectionRegistry);
    await ctx.plugin(llm.LlmRuntime ?? llm.default);
    await ctx.plugin(commands.CommandRuntime ?? commands.default);
    await ctx.plugin(agents.AgentRegistry);
    await ctx.plugin(meter.TokenMeter ?? meter.default);
    await ctx.plugin(basic.BasicCompactionEngine, {
      auto: false, maxTokens: 8192,
      summarizationProvider: 'xingchi', summarizationModel: 'm',
    });
    ctx.llm.registerAdapter(['xingchi'], new Adapter());
    ctx.provide('connection', { rpc: { handle(_channel, handler) { rpc = handler; return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});
    const call = (method, payload, kind = 'owner') => rpc(method, payload, signal, { principal: { kind } });
    const user = (text, source = 'user') => llm.createUserMessage({
      content: text === undefined ? [] : [{ type: 'text', text }],
      source: { kind: source },
    });

    // A child session created by a previous recovery: it inherited the real
    // input, then its own retry message carried no content at all. That is the
    // exact shape that used to make recovery report no resendable input.
    const source = ctx.sessions.create(randomUUID());
    const inheritedText = source.append('user/message', user('ORIGINAL-REQUEST'), { surfaceOp: 'append' });
    source.append('turn/start', { turn: 1 });
    source.append('step/start', { turn: 1, step: 1 });
    source.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: llm.createAssistantMessage({ source: { provider: 'xingchi', model: 'm' }, content: [{ type: 'text', text: 'ANSWER' }] }),
    }, { surfaceOp: 'append' });
    source.append('step/end', { turn: 1, step: 1 });
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    const child = ctx.sessions.fork(source.id, undefined, randomUUID());
    // The retry marker recovery itself delivers: empty content, kind 'retry'.
    child.append('user/message', user(undefined, 'retry'), { surfaceOp: 'append' });
    child.append('turn/start', { turn: 2 });

    const agent = {
      id: child.id, session: child, status: 'idle',
      options: { provider: 'xingchi', model: 'm' },
      whenIdle: async () => {},
      followup(message) { this.delivered = message; },
      runMaintenance(task) { return Promise.resolve().then(() => task(new AbortController().signal)); },
    };
    agent.ctx = scope.createScope(ctx, agent).ctx;
    await ctx.agents.register(agent);

    // Automatic recovery must not give up on a session whose only own message
    // is an empty retry marker: it falls back to the inherited input.
    const automatic = await call('prepare-recovery', { sessionId: child.id });
    assert.equal(automatic.ok, true,
      'recovery finds the inherited input instead of reporting none');
    assert.equal(automatic.value.messageId, inheritedText.data.id, 'it resolves to the original input');
    assert.equal(automatic.value.messageSeq < child.inheritedEventCount, true, 'the inherited input is below the fork boundary');

    // The resend must accept a retry-sourced event, so the chain can continue.
    const retryEvent = child.snapshotEvents().find(
      event => event.type === 'user/message' && event.data.source.kind === 'retry',
    );
    assert.ok(retryEvent, 'the fixture has a retry marker to resend');
    const resend = await call('resend-recovery', {
      sessionId: child.id, messageId: retryEvent.data.id, messageSeq: retryEvent.seq, repeat: true,
    });
    assert.equal(resend.ok, true, 'a retry-sourced message is a legal resend source');
    assert.ok(agent.delivered, 'the followup was delivered');

    // A session with genuinely nothing to resend still reports it plainly.
    const empty = ctx.sessions.create(randomUUID());
    const emptyAgent = {
      id: empty.id, session: empty, status: 'idle',
      options: { provider: 'xingchi', model: 'm' },
      whenIdle: async () => {},
      runMaintenance(task) { return Promise.resolve().then(() => task(new AbortController().signal)); },
    };
    emptyAgent.ctx = scope.createScope(ctx, emptyAgent).ctx;
    await ctx.agents.register(emptyAgent);
    const nothing = await call('prepare-recovery', { sessionId: empty.id });
    assert.equal(nothing.ok, false, 'an empty session still reports no input');
    assert.match(nothing.error.message, /No user input was found/);

    console.log('PASS recovery survives an empty retry marker and still reports truly empty sessions');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
