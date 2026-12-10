const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifySummarySizeGuard() {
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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-size-guard-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const requests = [];
  let summaryText = 'SUMMARY '.repeat(200);
  class Adapter extends llm.LlmAdapter {
    async *stream(options) {
      if (options.purpose !== 'compaction') {
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      requests.push({ semantic: JSON.stringify(options.messages).includes('Goal State') });
      const chunk = Math.max(1, Math.ceil(summaryText.length / 4));
      for (let at = 0; at < summaryText.length; at += chunk) {
        yield { type: 'text-delta', index: 0, text: summaryText.slice(at, at + chunk) };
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
    ctx.llm.registerAdapter(['xingchi'], new Adapter());
    ctx.provide('connection', { rpc: { handle() { return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});

    const build = turns => {
      const session = ctx.sessions.create(randomUUID());
      const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
      for (let index = 0; index < turns; index += 1) {
        session.append('user/message', user(`TASK ${index}: ${'x'.repeat(300)}`), { surfaceOp: 'append' });
        session.append('step/start', { turn: 1, step: index + 1 });
        session.append('assistant/message', {
          turn: 1, step: index + 1, stream: [],
          message: llm.createAssistantMessage({ source: { provider: 'xingchi', model: 'm' }, content: [{ type: 'text', text: `DID ${index}: ${'y'.repeat(300)}` }] }),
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
    const signal = new AbortController().signal;

    // A short conversation can afford the handoff sections.
    requests.length = 0;
    const small = build(20);
    await ctx.agents.register(small);
    assert.equal((await ctx.commands.execute(small, '/compact', [], signal)).result.kind, 'success');
    assert.equal(requests.at(-1).semantic, true, 'a short history requests the handoff sections');

    // A long one must not: the extra text would grow the summary past the
    // history it replaces, and the native engine then rolls everything back.
    requests.length = 0;
    const large = build(119);
    await ctx.agents.register(large);
    assert.equal((await ctx.commands.execute(large, '/compact', [], signal)).result.kind, 'success');
    assert.equal(requests.at(-1).semantic, false, 'a long history skips the handoff sections');

    // When the summary still cannot shrink the history, the report says so in
    // actionable words instead of surfacing the engine's internal wording.
    summaryText = 'LONG '.repeat(60000);
    requests.length = 0;
    const oversized = build(119);
    await ctx.agents.register(oversized);
    const failed = await ctx.commands.execute(oversized, '/compact', [], signal);
    assert.equal(failed.result.kind, 'error');
    assert.match(failed.result.text, /压缩未能减少历史体积/, 'it explains that the history did not shrink');
    assert.match(failed.result.text, /原有历史保留/, 'it reassures the history is intact');

    console.log('PASS handoff sections are gated by history length and a non-shrinking summary explains itself');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });