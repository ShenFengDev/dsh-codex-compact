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
  }
  const icon = fs.readFileSync(path.join(root, 'icon.svg'), 'utf8');
  assert.ok(icon.includes('viewBox="0 0 36 36"'));
  assert.ok(!/<(?:script|image|foreignObject|text)\b|\bon\w+\s*=/i.test(icon));
  console.log('PASS bundle manifest, patch, locales and self-contained icon');

  const [{ Context }, sessionModule, projectionModule, meterModule, llmModule, basicModule, commandModule, compactModule] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-projection'),
    load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-llm'),
    load(backend.name),
    load('@deepseek-ai/dsh-commands'),
    import(pathToFileURL(path.join(root, 'index.js')).href),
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
  const ctx = new Context();
  await ctx.plugin(sessionModule.SessionStore);
  await ctx.plugin(projectionModule.SessionProjectionRegistry);
  await ctx.plugin(meterModule.TokenMeter ?? meterModule.default);
  await ctx.plugin(llmModule.LlmRuntime ?? llmModule.default);
  await ctx.plugin(commandModule.CommandRuntime ?? commandModule.default);
  ctx.llm.registerAdapter(['fixture'], new FixtureAdapter());
  await ctx.plugin(basicModule.BasicCompactionEngine, backend.config);
  await ctx.plugin(compactModule);
  try {
    assert.ok(ctx.compaction, 'backend activation');
    assert.equal(ctx.compaction.config.auto, false);
    const events = [];
    ctx.on('session/event', (owner, event) => { events.push(event); });
    const session = ctx.sessions.create(randomUUID());
    const controller = new AbortController();
    let busy = false;
    const agent = {
      ctx,
      session,
      options: { provider: 'fixture', model: 'offline' },
      runMaintenance(task) {
        if (busy) throw new Error('fixture agent is busy');
        busy = true;
        return Promise.resolve().then(() => task(new AbortController().signal)).finally(() => { busy = false; });
      },
    };
    assert.equal(ctx.commands.list(agent).filter(item => item.name === 'compact').length, 1);
    const execute = async line => (await ctx.commands.execute(agent, line, [], controller.signal)).result;
    const empty = await execute('/compact');
    assert.equal(empty.kind, 'success');
    assert.match(empty.text, /暂无可压缩/);
    assert.equal(summaries, 0);
    console.log('PASS registered /compact and empty-history no-op');

    const usage = await execute('/compact extra');
    assert.equal(usage.kind, 'error');
    assert.match(usage.text, /不带参数/);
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
      signal: controller.signal, tools: [], toolHistory: {},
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
    assert.match(JSON.stringify(isolated.messages), /Earlier work/);
    assert.match(JSON.stringify(isolated.messages), /Tool output/);
    assert.match(JSON.stringify(isolated.messages), /call-a/);
    assert.match(JSON.stringify(isolated.messages), /call-b/);
    assert.ok(isolated.messages[1].content.some(block => block.type === 'image' && block.ref === 'fixture-image'));
    const result = await execute('/compact');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /^已压缩 /);
    assert.equal(summaries, 1);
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

    const aborted = new AbortController();
    aborted.abort(new Error('fixture cancellation'));
    await assert.rejects(ctx.commands.execute(agent, '/compact', [], aborted.signal), /fixture cancellation/);
    assert.equal(summaries, 1);
    console.log('PASS cancelled invocation does not summarize');
  } finally {
    await ctx.fiber.dispose();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
