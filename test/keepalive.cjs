const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyCompactionKeepAlive() {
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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-keepalive-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const ctx = new Context();
  const summaryCalls = [];
  let summaryDelayMs = 0;
  let summaryAborted = false;
  class Adapter extends llm.LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'compaction') {
        summaryCalls.push(options);
        if (summaryDelayMs > 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, summaryDelayMs);
            options.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              summaryAborted = true;
              reject(new Error('aborted'));
            }, { once: true });
          });
        }
        yield { type: 'text-delta', index: 0, text: 'SUMMARY' };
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
    let rpc;
    ctx.provide('connection', { rpc: { handle(_channel, handler) { rpc = handler; return () => {}; } } });
    ctx.provide('webServer', {});
    await ctx.plugin(plugin, {});
    const call = (method, payload, kind = 'owner') => rpc(method, payload, new AbortController().signal, { principal: { kind } });

    const build = count => {
      const session = ctx.sessions.create(randomUUID());
      const user = text => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
      for (let index = 0; index < count; index += 1) {
        session.append('user/message', user(`TASK-${index}`), { surfaceOp: 'append' });
        session.append('step/start', { turn: 1, step: index + 1 });
        session.append('assistant/message', {
          turn: 1, step: index + 1, stream: [],
          message: llm.createAssistantMessage({ source: { provider: 'xingchi', model: 'm' }, content: [{ type: 'text', text: `DID-${index}` }] }),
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

    // 1) A dead browser connection must not kill the compaction. The command is
    // invoked with a signal that aborts immediately, exactly like a backgrounded
    // page whose socket dropped. The awaiting call rejects (the framework stops
    // waiting on abort) but the transaction itself must still finish.
    summaryDelayMs = 300;
    const resilient = build(40);
    await ctx.agents.register(resilient);
    const assistantBefore = resilient.session.deriveMessages().filter(m => m.role === 'assistant').length;
    const deadController = new AbortController();
    const pending = ctx.commands.execute(resilient, '/compact', [], deadController.signal).catch(error => ({ rejected: error }));
    deadController.abort(new Error('page hidden, socket dropped'));
    await pending;
    // Wait for the host-side transaction to settle despite the dropped caller.
    for (let wait = 0; wait < 60; wait += 1) {
      const now = resilient.session.deriveMessages().filter(m => m.role === 'assistant').length;
      if (now < assistantBefore / 2) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const assistantAfter = resilient.session.deriveMessages().filter(m => m.role === 'assistant').length;
    assert.equal(summaryAborted, false, 'the summary request was never aborted by the dead caller');
    assert.ok(summaryCalls.length >= 1, 'the summary request actually ran');
    assert.ok(assistantAfter < assistantBefore,
      `the compaction completed after the caller died (${assistantBefore} -> ${assistantAfter})`);

    // 2) Explicit cancel rolls the history back untouched.
    summaryCalls.length = 0;
    summaryAborted = false;
    summaryDelayMs = 5000;
    const cancellable = build(40);
    await ctx.agents.register(cancellable);
    // Command lifecycle events (command/run, command/done) are logged by the
    // framework around every invocation, so compare the conversation itself:
    // no history may be replaced or removed by a cancelled transaction.
    const messagesBefore = cancellable.session.deriveMessages().length;
    const surfaceBefore = cancellable.session.snapshotEvents().filter(e => e.surfaceOp !== undefined).length;
    const running = ctx.commands.execute(cancellable, '/compact', [], new AbortController().signal);
    await new Promise(resolve => setTimeout(resolve, 200));
    const status = await call('compaction-status', { sessionId: cancellable.id });
    assert.equal(status.value.running, true, 'status reports the running compaction');
    const cancelled = await call('cancel-compaction', { sessionId: cancellable.id });
    assert.equal(cancelled.value.cancelled, true, 'cancel reports it stopped something');
    const cancelledResult = await running;
    assert.equal(cancelledResult.result.kind, 'error');
    assert.match(cancelledResult.result.text, /取消/);
    assert.equal(cancellable.session.deriveMessages().length, messagesBefore,
      'a cancelled compaction leaves the conversation exactly as it was');
    assert.equal(cancellable.session.snapshotEvents().filter(e => e.surfaceOp !== undefined).length, surfaceBefore,
      'a cancelled compaction replaces no history');
    assert.equal(cancellable.session.snapshotEvents().some(e => e.type === 'compaction/summary'), false,
      'no summary was committed');
    const afterCancel = await call('compaction-status', { sessionId: cancellable.id });
    assert.equal(afterCancel.value.running, false, 'the slot is released after cancel');

    // 3) Cancelling when nothing runs is a harmless no-op.
    const idle = await call('cancel-compaction', { sessionId: cancellable.id });
    assert.equal(idle.value.cancelled, false);

    console.log('PASS compaction survives a dead caller and cancels back to the original history');
  } finally {
    await ctx.fiber.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(directory, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
