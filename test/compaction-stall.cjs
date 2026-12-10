const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyCompactionStall() {
  const root = path.resolve(__dirname, '..');
  const loadLocal = name => import(pathToFileURL(path.join(root, name)).href);
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })).href);
  const [{ Context }, plugin, sessions, llm, commands, agents, agentModule, scope, basic, meter, projections] = await Promise.all([
    load('@deepseek-ai/cordis'), loadLocal('index.js'),
    load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-commands'), load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-agent'), load('@deepseek-ai/dsh-scope'),
    load('@deepseek-ai/dsh-compaction-basic'), load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-session-projection'),
  ]);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-compaction-stall-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  let summaryAttempts = 0;
  let stallForever = true;
  let summaryBody = 'SUMMARY '.repeat(200);
  class Adapter extends llm.LlmAdapter {
    constructor(provider) {
      super();
      this.provider = provider;
    }
    // The endpoint gate reads this shape from the live adapter.
    current() {
      return { profiles: new Map([[this.provider, { baseURL: 'https://api.xingchiapi.com/v1' }]]) };
    }
    async *stream(options) {
      if (options.purpose !== 'compaction') {
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      summaryAttempts += 1;
      if (stallForever) {
        // The provider accepts the request and never answers. This is the shape
        // that used to hold the compaction slot forever.
        await new Promise(() => {});
        return;
      }
      const chunk = Math.max(1, Math.ceil(summaryBody.length / 4));
      for (let at = 0; at < summaryBody.length; at += chunk) {
        yield { type: 'text-delta', index: 0, text: summaryBody.slice(at, at + chunk) };
      }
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
      auto: false,
      summarizationProvider: 'xingchi', summarizationModel: 'm',
    });
    ctx.llm.registerAdapter(['xingchi'], new Adapter('xingchi'));
    let rpc;
    ctx.provide('connection', { rpc: { handle(_channel, handler) { rpc = handler; return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});
    const call = (method, payload, kind = 'owner') => rpc(method, payload, new AbortController().signal, { principal: { kind } });

    const build = () => {
      const session = ctx.sessions.create(randomUUID());
      const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
      for (let index = 0; index < 95; index += 1) {
        session.append('user/message', user(`TASK ${index}: ${'x'.repeat(200)}`), { surfaceOp: 'append' });
        session.append('step/start', { turn: 1, step: index + 1 });
        session.append('assistant/message', {
          turn: 1, step: index + 1, stream: [],
          message: llm.createAssistantMessage({ source: { provider: 'xingchi', model: 'm' }, content: [{ type: 'text', text: `DID ${index}: ${'y'.repeat(200)}` }] }),
        }, { surfaceOp: 'append' });
        session.append('step/end', { turn: 1, step: index + 1 });
      }
      const agent = {
        id: session.id, session, status: 'idle', options: { provider: 'xingchi', model: 'm' },
        whenIdle: async () => {},
        runMaintenance(task) { return Promise.resolve().then(() => task(new AbortController().signal)); },
      };
      agent.ctx = scope.createScope(ctx, agent).ctx;
      return agent;
    };

    // 1) A stalled upstream must not jail the slot. Cancel has to settle the
    // caller even though the transaction is stuck inside a stream read.
    const stalled = build();
    await ctx.agents.register(stalled);
    await new Promise(resolve => setTimeout(resolve, 150));
    const pending = ctx.commands.execute(stalled, '/compact', [], new AbortController().signal).then(
      value => ({ settled: 'resolved', value }),
      error => ({ settled: 'rejected', value: error }),
    );
    await new Promise(resolve => setTimeout(resolve, 300));
    const runningStatus = await call('compaction-status', { sessionId: stalled.id });
    assert.equal(runningStatus.value.running, true, 'the stalled compaction is reported as running');

    const cancelled = await call('cancel-compaction', { sessionId: stalled.id });
    assert.equal(cancelled.value.cancelled, true, 'cancel acknowledges the running compaction');
    const outcome = await Promise.race([
      pending,
      new Promise(resolve => setTimeout(() => resolve({ settled: 'hung' }), 2000)),
    ]);
    assert.equal(outcome.settled, 'resolved', 'cancel settles the caller instead of hanging forever');
    assert.match(outcome.value.result.text, /取消/);
    const releasedStatus = await call('compaction-status', { sessionId: stalled.id });
    assert.equal(releasedStatus.value.running, false, 'the slot is released so /compact works again');

    // 2) An unfixable history must back off instead of paying for a summary
    // on every turn.
    stallForever = false;
    summaryAttempts = 0;
    summaryBody = 'LONG '.repeat(60000);
    const stuckSession = build();
    await ctx.agents.register(stuckSession);
    await new Promise(resolve => setTimeout(resolve, 150));
    for (let round = 0; round < 4; round += 1) {
      agentModule.emitAgentEvent(ctx, stuckSession, 'agent/status', { status: 'running' });
      agentModule.emitAgentEvent(ctx, stuckSession, 'agent/status', { status: 'idle' });
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    assert.equal(summaryAttempts, 1,
      `a failed automatic compaction backs off, got ${summaryAttempts} attempts over 4 idle transitions`);

    console.log('PASS a stalled compaction cancels to a free slot and a failing one backs off');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
