const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

const XINGCHI_BASE_URL = 'https://api.xingchiapi.com/v1';
const OTHER_BASE_URL = 'https://api.example.com/v1';

// The GUI selection is the ONLY trigger. A session that still carries an older
// xingchi request header (the user just switched away, no request has gone out
// yet) must not be compacted, and neither must one whose last intercepted
// request was xingchi while the live selection is something else.
module.exports = async function verifyProviderGate() {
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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-provider-gate-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const summaryRequests = [];
  const routes = {
    xingchi: { baseURL: XINGCHI_BASE_URL },
    mirror: { baseURL: OTHER_BASE_URL },
  };
  class Adapter extends llm.LlmAdapter {
    constructor(provider) {
      super();
      this.provider = provider;
    }
    current() {
      return { profiles: new Map([[this.provider, { baseURL: routes[this.provider].baseURL }]]) };
    }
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
    for (const provider of Object.keys(routes)) {
      ctx.llm.registerAdapter([provider], new Adapter(provider));
    }
    ctx.provide('connection', { rpc: { handle() { return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});

    // `selection` is what the GUI shows now; `headerProvider` is what the last
    // request (if any) recorded. A session can have both disagree.
    const build = ({ selection, headerProvider, optionsProvider, count }) => {
      const session = ctx.sessions.create(randomUUID());
      const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
      for (let index = 0; index < count; index += 1) {
        session.append('user/message', user(`USER-${index}`), { surfaceOp: 'append' });
        session.append('step/start', { turn: 1, step: index + 1 });
        session.append('assistant/message', {
          turn: 1, step: index + 1, stream: [],
          message: llm.createAssistantMessage({
            source: { provider: headerProvider, model: 'm' },
            content: [{ type: 'text', text: `ANSWER-${index}` }],
          }),
        }, { surfaceOp: 'append' });
        session.append('step/end', { turn: 1, step: index + 1 });
      }
      session.requestHeader = () => ({ config: { provider: headerProvider, model: 'm' } });
      let running = false;
      const agent = {
        id: session.id, session, status: 'idle',
        options: { provider: optionsProvider, model: 'm' },
        model: { current: () => ({ provider: selection, model: 'm' }) },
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
    const settle = async (agent, limit) => {
      agentModule.emitAgentEvent(ctx, agent, 'agent/status', { status: 'running' });
      agentModule.emitAgentEvent(ctx, agent, 'agent/status', { status: 'idle' });
      for (let wait = 0; wait < 60 && countAssistants(agent) > limit; wait += 1) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await new Promise(resolve => setTimeout(resolve, 120));
    };

    // Control: the selection itself is xingchi, so compaction is expected.
    const selected = build({ selection: 'xingchi', headerProvider: 'xingchi', optionsProvider: 'xingchi', count: 95 });
    await ctx.agents.register(selected);
    await new Promise(resolve => setTimeout(resolve, 150));
    await settle(selected, 30);
    assert.ok(summaryRequests.length >= 1, 'a session whose live selection is xingchi is compacted');
    assert.ok(countAssistants(selected) < 30, `xingchi selection compacts, got ${countAssistants(selected)}`);
    console.log('PASS live xingchi selection still compacts its over-budget history');

    // The reported bug: the selection moved to another provider, no request has
    // been sent since, so the recorded header still names xingchi.
    summaryRequests.length = 0;
    const staleHeader = build({ selection: 'mirror', headerProvider: 'xingchi', optionsProvider: 'xingchi', count: 95 });
    await ctx.agents.register(staleHeader);
    await new Promise(resolve => setTimeout(resolve, 150));
    await settle(staleHeader, 95);
    assert.equal(countAssistants(staleHeader), 95,
      'a session switched away from xingchi keeps its history even while the old header still says xingchi');
    assert.equal(summaryRequests.length, 0, 'no summary request is made for a non-xingchi selection');
    console.log('PASS a stale xingchi request header cannot trigger compaction after the selection moved away');

    // Same, with the stale value living in the intercepted-request stats.
    summaryRequests.length = 0;
    const staleStats = build({ selection: 'mirror', headerProvider: 'mirror', optionsProvider: 'mirror', count: 95 });
    await ctx.agents.register(staleStats);
    await new Promise(resolve => setTimeout(resolve, 150));
    await settle(staleStats, 95);
    assert.equal(countAssistants(staleStats), 95, 'a non-xingchi selection is never compacted');
    assert.equal(summaryRequests.length, 0, 'no summary request leaves a non-xingchi selection');
    console.log('PASS a non-xingchi selection is never auto-compacted');

    // No recorded selection at all (fresh agent): fall back to the live route
    // rather than to something a previous request left behind.
    summaryRequests.length = 0;
    const noModel = build({ selection: undefined, headerProvider: 'mirror', optionsProvider: 'mirror', count: 95 });
    delete noModel.model;
    await ctx.agents.register(noModel);
    await new Promise(resolve => setTimeout(resolve, 150));
    await settle(noModel, 95);
    assert.equal(countAssistants(noModel), 95, 'without a recorded selection the header route decides and it is not xingchi');
    assert.equal(summaryRequests.length, 0, 'no summary request without a xingchi selection');
    console.log('PASS an agent without a recorded selection follows the header route instead of a stale guess');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });