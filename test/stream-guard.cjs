const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const anchor = process.env.DSH_INSTALL_DIR;
  assert.ok(anchor, 'Run with the installed DSH runtime and DSH_INSTALL_DIR.');
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [anchor] })).href);
  const { BlockAssembler } = await load('@deepseek-ai/dsh-llm');
  const { uniqueToolCalls, guardToolCalls } = await import(pathToFileURL(path.resolve(__dirname, '..', 'stream-guard.js')).href);
  const source = async function* (chunks) { yield* chunks; };
  const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks; };
  const tool = (index, id, args = '{}', delta = true) => [
    { type: 'block-start', index, blockType: 'tool-call' },
    ...delta ? [{ type: 'tool-call-delta', index, id, name: 'fixture', argumentsDelta: args }] : [],
    { type: 'block-end', index, block: { type: 'tool-call', id, name: 'fixture', arguments: args } },
  ];
  const text = (index, value) => [
    { type: 'block-start', index, blockType: 'text' },
    { type: 'text-delta', index, text: value },
    { type: 'block-end', index, block: { type: 'text', text: value } },
  ];
  const finish = blocks => ({
    type: 'finish', reason: { kind: 'tool-calls' },
    replayState: { response: { kind: 'pi-ai', version: 2 }, blocks },
  });
  const assemble = chunks => { const value = new BlockAssembler(); chunks.forEach(chunk => value.push(chunk)); return value; };
  const checked = async chunks => assemble(await collect(uniqueToolCalls(source(chunks))));

  const ordinary = [...text(0, 'Ready'), ...tool(1, 'call-a'), finish([{ type: 'text' }, { type: 'tool-call' }])];
  assert.deepEqual(await collect(uniqueToolCalls(source(ordinary))), ordinary);
  console.log('PASS ordinary stream remains unchanged');

  for (const delta of [false, true]) {
    const result = await checked([
      ...tool(0, 'call-a'), ...tool(1, 'call-a', '{}', delta),
      finish([{ type: 'tool-call', thoughtSignature: 'first' }, { type: 'tool-call', thoughtSignature: 'duplicate' }]),
    ]);
    assert.equal(result.blocks().length, 1);
    assert.equal(result.blocks()[0].id, 'call-a');
    assert.equal(result.replayState.blocks.length, 1);
    assert.equal(result.replayState.blocks[0].thoughtSignature, 'first');
  }
  console.log('PASS duplicate tool blocks with and without deltas are removed with replay metadata');

  const identicalArguments = await checked([...tool(0, 'call-a'), ...tool(1, 'call-b'), { type: 'finish', reason: { kind: 'tool-calls' } }]);
  assert.equal(identicalArguments.blocks().length, 2);
  console.log('PASS distinct ids retain two legitimate identical tool calls');

  for (const changed of [
    tool(1, 'call-a', '{"changed":true}'),
    tool(1, 'call-a').map(chunk => chunk.type === 'block-end' ? { ...chunk, block: { ...chunk.block, name: 'other' } } : chunk),
  ]) {
    await assert.rejects(collect(uniqueToolCalls(source([...tool(0, 'call-a'), ...changed]))), error => error.code === 'MALFORMED_RESPONSE');
  }
  console.log('PASS reused ids with conflicting names or arguments fail before assistant commit');

  const a = tool(0, 'call-a');
  const b = tool(1, 'call-b');
  const interleaved = [a[0], b[0], ...text(2, 'between'), b[1], b[2], a[1], a[2], finish([
    { type: 'tool-call', thoughtSignature: 'a' }, { type: 'tool-call', thoughtSignature: 'b' }, { type: 'text', textSignature: 'text' },
  ])];
  assert.deepEqual(await collect(uniqueToolCalls(source(interleaved))), interleaved);
  const parallel = await checked(interleaved);
  assert.deepEqual(parallel.blocks().map(block => block.type === 'tool-call' ? block.id : block.text), ['call-a', 'call-b', 'between']);
  assert.equal(parallel.replayState.blocks[2].textSignature, 'text');
  console.log('PASS parallel tool completion preserves original block order and signatures');

  const originalA = tool(0, 'call-a');
  const overlapping = await checked([
    originalA[0], ...tool(1, 'call-b'), ...tool(2, 'call-a', '{}', false), originalA[1], originalA[2],
    finish([
      { type: 'tool-call', thoughtSignature: 'first-a' },
      { type: 'tool-call', thoughtSignature: 'b' },
      { type: 'tool-call', thoughtSignature: 'duplicate-a' },
    ]),
  ]);
  assert.deepEqual(overlapping.blocks().map(block => block.id), ['call-a', 'call-b']);
  assert.deepEqual(overlapping.replayState.blocks.map(block => block.thoughtSignature), ['first-a', 'b']);
  console.log('PASS interleaved duplicates retain first-start order even when the duplicate completes earlier');

  const after = await checked([
    ...tool(0, 'call-a'), ...tool(1, 'call-a', '{}', false), ...text(2, 'after'),
    finish([{ type: 'tool-call' }, { type: 'tool-call' }, { type: 'text', textSignature: 'after-signature' }]),
  ]);
  assert.deepEqual(after.blocks().map(block => block.type), ['tool-call', 'text']);
  assert.equal(after.replayState.blocks[1].textSignature, 'after-signature');
  console.log('PASS removing a duplicate preserves subsequent text and its replay alignment');

  const deltaOnly = await checked([
    { type: 'tool-call-delta', index: 0, id: 'call-a', name: 'fixture', argumentsDelta: '{}' },
    { type: 'tool-call-delta', index: 1, id: 'call-a', name: 'fixture', argumentsDelta: '{}' },
    finish([{ type: 'tool-call' }, { type: 'tool-call' }]),
  ]);
  assert.equal(deltaOnly.blocks().length, 1);
  assert.equal(deltaOnly.replayState.blocks.length, 1);
  console.log('PASS delta-only tool streams retain one matching call');

  const truncated = await checked([
    ...text(0, 'retained'), ...tool(1, 'call-a').slice(0, 2),
    { ...finish([{ type: 'text' }, { type: 'tool-call' }]), reason: { kind: 'max-tokens' } },
  ]);
  assert.deepEqual(truncated.blocks(), [{ type: 'text', text: 'retained' }]);
  assert.equal(truncated.replayState.blocks.length, 1);
  console.log('PASS max-token truncation retains native tool-discard behavior');

  for (const reason of [
    { kind: 'max-tokens' },
    { kind: 'error', failure: { code: 'FIXTURE', message: 'fixture provider failure' } },
    { kind: 'aborted', failure: { code: 'ABORTED', message: 'fixture cancellation' } },
  ]) {
    const failed = await checked([
      ...tool(0, 'call-a'), ...tool(1, 'call-a', '{').slice(0, 2), ...text(2, 'retained'),
      { ...finish([{ type: 'tool-call' }, { type: 'tool-call' }, { type: 'text' }]), reason },
    ]);
    assert.deepEqual(failed.finish, reason);
    if (reason.kind === 'max-tokens') assert.deepEqual(failed.blocks(), [{ type: 'text', text: 'retained' }]);
  }
  console.log('PASS partial duplicate arguments preserve max-token, failure and abort terminal reasons');

  const oldReplay = await checked([
    ...tool(0, 'call-a'), ...tool(1, 'call-a', '{}', false),
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { blocks: [
      { type: 'tool-call', id: 'call-a' }, { type: 'tool-call', id: 'call-a' },
    ] } } },
  ]);
  assert.equal(oldReplay.replayState.response.blocks.length, 1);
  const invalidReplay = await checked([
    ...tool(0, 'call-a'), ...tool(1, 'call-a', '{}', false), finish([{ type: 'tool-call' }]),
  ]);
  assert.equal(invalidReplay.replayState, undefined);
  console.log('PASS legacy replay is pruned and mismatched metadata is discarded');

  const repeatedIndex = await checked([...tool(0, 'call-a'), ...tool(0, 'call-a'), { type: 'finish', reason: { kind: 'tool-calls' } }]);
  assert.equal(repeatedIndex.blocks().length, 1);
  const marker = new Error('fixture transport failure');
  const broken = async function* () { yield* tool(0, 'call-a'); throw marker; };
  await assert.rejects(collect(uniqueToolCalls(broken())), error => error === marker);
  console.log('PASS same-index repeats and upstream errors retain expected semantics');

  const cancellation = new AbortController();
  const abortReason = new Error('fixture user stop');
  const aborting = async function* () {
    yield* tool(0, 'call-a', '{').slice(0, 2);
    yield* text(1, 'retained before stop');
    cancellation.abort(abortReason);
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: abortReason.message } } };
  };
  const interrupted = new BlockAssembler();
  await assert.rejects((async () => {
    for await (const chunk of uniqueToolCalls(aborting())) {
      cancellation.signal.throwIfAborted();
      interrupted.push(chunk);
    }
  })(), error => error === abortReason);
  assert.deepEqual(interrupted.interruptedBlocks(), [{ type: 'text', text: 'retained before stop' }]);
  const brokenWithText = async function* () {
    yield* tool(0, 'call-a', '{').slice(0, 2);
    yield* text(1, 'retained before transport failure');
    throw marker;
  };
  const interruptedTransport = new BlockAssembler();
  await assert.rejects((async () => {
    for await (const chunk of uniqueToolCalls(brokenWithText())) interruptedTransport.push(chunk);
  })(), error => error === marker);
  assert.deepEqual(interruptedTransport.interruptedBlocks(), [{ type: 'text', text: 'retained before transport failure' }]);
  console.log('PASS stopping or failing during an open identified tool call preserves streamed text');

  let nextCalls = 0;
  const wrapped = guardToolCalls(Object.freeze({ purpose: 'fixture' }), () => { nextCalls += 1; return source(ordinary); });
  assert.deepEqual(await collect(wrapped), ordinary);
  assert.equal(nextCalls, 1);
  let advance;
  const blocked = new Promise(resolve => { advance = resolve; });
  const incremental = async function* () { yield text(0, 'live')[0]; await blocked; yield text(0, 'live')[1]; };
  const live = uniqueToolCalls(incremental());
  assert.equal((await live.next()).value.type, 'block-start');
  advance();
  assert.equal((await live.next()).value.text, 'live');
  await live.return();
  console.log('PASS waterfall calls next once and ordinary text remains live');

  const adapterRoot = path.dirname(require.resolve('@deepseek-ai/dsh-llm-pi-ai/package.json', { paths: [anchor] }));
  const piStream = path.resolve(adapterRoot, '..', '..', '@earendil-works', 'pi-ai', 'dist', 'api', 'openai-responses-shared.js');
  const { processResponsesStream } = await import(pathToFileURL(piStream).href);
  const model = { id: 'fixture', name: 'fixture', api: 'openai-responses', provider: 'openai', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const item = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'fixture', arguments: '{}' };
  const done = { type: 'response.output_item.done', output_index: 0, item };
  const completed = { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [item] } };
  const replay = async repeats => {
    const output = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const chunks = [];
    await processResponsesStream(source([
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' },
      done, ...Array(repeats).fill(done), completed,
    ]), output, { push(event) {
      if (event.type === 'toolcall_start') chunks.push({ type: 'block-start', index: event.contentIndex, blockType: 'tool-call' });
      if (event.type === 'toolcall_delta') chunks.push({ type: 'tool-call-delta', index: event.contentIndex, id: event.partial.content[event.contentIndex].id, name: 'fixture', argumentsDelta: event.delta });
      if (event.type === 'toolcall_end') chunks.push({ type: 'block-end', index: event.contentIndex, block: { type: 'tool-call', id: event.toolCall.id, name: event.toolCall.name, arguments: JSON.stringify(event.toolCall.arguments) } });
    } }, model);
    chunks.push(finish(output.content.map(() => ({ type: 'tool-call' }))));
    const guarded = await collect(uniqueToolCalls(source(chunks)));
    const message = assemble(guarded);
    return { rawCount: output.content.length, message };
  };
  for (const repeats of [0, 1, 3]) {
    const { rawCount, message } = await replay(repeats);
    assert.equal(rawCount, repeats + 1);
    assert.equal(message.blocks().length, 1);
    assert.equal(message.blocks()[0].id, 'call_fixture|fc_fixture');
    assert.equal(message.replayState.blocks.length, 1);
  }
  console.log('PASS installed Responses parser reproduces 1/2/4 calls; guard and native assembler always retain one');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
