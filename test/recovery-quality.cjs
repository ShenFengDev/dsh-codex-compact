const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyRecoveryQuality() {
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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-recovery-quality-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const summaryRequests = [];
  const conversationRequests = [];
  class Adapter extends llm.LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'compaction') {
        summaryRequests.push(options);
        yield { type: 'text-delta', index: 0, text: 'SUMMARY' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      conversationRequests.push(options);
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

    const session = ctx.sessions.create(randomUUID());
    const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
    for (let index = 0; index < 40; index += 1) {
      session.append('user/message', user(`TASK-${index}`), { surfaceOp: 'append' });
      session.append('step/start', { turn: 1, step: index + 1 });
      session.append('assistant/message', {
        turn: 1, step: index + 1, stream: [],
        message: llm.createAssistantMessage({ source: { provider: 'xingchi', model: 'm' }, content: [{ type: 'text', text: `DID-${index}` }] }),
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn: 1, step: index + 1 });
    }
    const agent = {
      id: session.id, session, status: 'idle', options: { provider: 'xingchi', model: 'm' },
      whenIdle: async () => {},
      runMaintenance(task) { return Promise.resolve().then(() => task(new AbortController().signal)); },
    };
    agent.ctx = scope.createScope(ctx, agent).ctx;
    await ctx.agents.register(agent);
    const signal = new AbortController().signal;

    assert.equal((await ctx.commands.execute(agent, '/compact', [], signal)).result.kind, 'success');
    // The recovery summary has to name what a resumed turn needs: the goal, the
    // files already touched, the commands that mattered and the user's course
    // corrections. A generic prose summary loses exactly those.
    const instruction = JSON.stringify(summaryRequests.at(-1)?.messages ?? []);
    for (const heading of ['Goal State', 'Modified Files', 'Key Commands', 'User Corrections']) {
      assert.match(instruction, new RegExp(heading), `the summary instruction requests "${heading}"`);
    }

    const options = Object.freeze({
      provider: 'xingchi', model: 'm', purpose: 'conversation', sessionId: session.id,
      messages: Object.freeze(session.deriveMessages()), signal,
    });
    for await (const _ of ctx.llm.stream(options)) {}
    const upstreamId = conversationRequests.at(-1).sessionId;
    // Compaction rewrote the history, so the provider's cached prefix is dead.
    // A fresh id gives the next request a cold cache under a new key.
    assert.match(upstreamId, /^rot-[0-9a-f]{24}$/, 'the next request uses a rotated upstream id');
    console.log('PASS compaction requests semantic sections and rotates the upstream cache key');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });