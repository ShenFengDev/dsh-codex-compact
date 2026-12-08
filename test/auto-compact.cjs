const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyAutoCompact() {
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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-auto-compact-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const summaryRequests = [];
  class Adapter extends llm.LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'compaction') {
        summaryRequests.push(options);
        yield { type: 'text-delta', index: 0, text: 'SUMMARY-OF-EARLIER-WORK' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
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
    ctx.provide('connection', { rpc: { handle() { return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});

    const build = count => {
      const session = ctx.sessions.create(randomUUID());
      const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
      for (let index = 0; index < count; index += 1) {
        session.append('user/message', user(`USER-${index}`), { surfaceOp: 'append' });
        session.append('step/start', { turn: 1, step: index + 1 });
        session.append('assistant/message', {
          turn: 1, step: index + 1, stream: [],
          message: llm.createAssistantMessage({ source: { provider: 'xingchi', model: 'm' }, content: [{ type: 'text', text: `ANSWER-${index}` }] }),
        }, { surfaceOp: 'append' });
        session.append('step/end', { turn: 1, step: index + 1 });
      }
      let running = false;
      const agent = {
        id: session.id, session, status: 'idle',
        options: { provider: 'xingchi', model: 'm' },
        whenIdle: async () => {},
        runMaintenance(task) {
          if (running) throw new Error('agent already has active work');
          running = true;
          return Promise.resolve().then(() => task(new AbortController().signal)).finally(() => { running = false; });
        },
      };
      agent.ctx = scope.createScope(ctx, agent).ctx;
      return agent;
    };
    const countAssistants = agent => agent.session.deriveMessages().filter(message => message.role === 'assistant').length;
    const cycleIdle = async agent => {
      agentModule.emitAgentEvent(ctx, agent, 'agent/status', { status: 'running' });
      agentModule.emitAgentEvent(ctx, agent, 'agent/status', { status: 'idle' });
      // The maintenance transaction settles asynchronously after the transition.
      for (let wait = 0; wait < 60 && agent.session.deriveMessages().filter(m => m.role === 'assistant').length > 30; wait += 1) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };

    const over = build(95);
    await ctx.agents.register(over);
    await new Promise(resolve => setTimeout(resolve, 150));
    const beforeOver = countAssistants(over);
    await cycleIdle(over);
    const afterOver = countAssistants(over);
    assert.equal(beforeOver, 95, 'the fixture starts above the automatic budget');
    assert.ok(summaryRequests.length >= 1, 'automatic compaction issues a summary request');
    assert.ok(afterOver < 20, `an over-budget session is compacted before the upstream ceiling, got ${afterOver}`);

    summaryRequests.length = 0;
    const under = build(20);
    await ctx.agents.register(under);
    await new Promise(resolve => setTimeout(resolve, 150));
    const beforeUnder = countAssistants(under);
    agentModule.emitAgentEvent(ctx, under, 'agent/status', { status: 'running' });
    agentModule.emitAgentEvent(ctx, under, 'agent/status', { status: 'idle' });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(countAssistants(under), beforeUnder, 'an under-budget session keeps its history untouched');
    assert.equal(summaryRequests.length, 0, 'no summary request is made below the budget');
    console.log('PASS idle transition compacts an over-budget session and leaves an under-budget session untouched');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
