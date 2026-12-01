function conflictingCall(id) {
  const error = new Error(`Conflicting tool calls share the same id: ${id}`);
  error.code = 'MALFORMED_RESPONSE';
  return error;
}

function pruneReplay(chunk, order, dropped) {
  if (dropped.size === 0 || chunk.replayState === undefined) return chunk;
  const envelope = chunk.replayState;
  const filter = blocks => blocks.filter((_, position) => !dropped.has(order[position]));
  if (Array.isArray(envelope.blocks) && envelope.blocks.length === order.length) {
    return { ...chunk, replayState: { ...envelope, blocks: filter(envelope.blocks) } };
  }
  if (Array.isArray(envelope.response?.blocks) && envelope.response.blocks.length === order.length) {
    return { ...chunk, replayState: { ...envelope, response: { ...envelope.response, blocks: filter(envelope.response.blocks) } } };
  }
  const { replayState, ...withoutReplay } = chunk;
  return withoutReplay;
}

export async function* uniqueToolCalls(source) {
  const tools = new Map();
  const calls = new Map();
  const order = [];
  const indices = new Set();
  const dropped = new Set();
  const queue = [];
  const pending = [];
  let decided = 0;
  let finished = false;
  const decideReady = () => {
    while (decided < pending.length) {
      const state = pending[decided];
      const id = state.block?.id ?? state.id;
      if (id === undefined && !state.closed) break;
      state.keep = !calls.has(id);
      if (state.keep) calls.set(id, state);
      else dropped.add(state.index);
      decided += 1;
    }
  };
  const validateCalls = () => {
    const completed = new Map();
    for (const state of pending) {
      const block = state.block;
      const previous = completed.get(block.id);
      if (previous) {
        if (state.keep || previous.name !== block.name || previous.arguments !== block.arguments) throw conflictingCall(block.id);
      } else {
        if (!state.keep) throw conflictingCall(block.id);
        completed.set(block.id, block);
      }
    }
  };
  const settlePending = () => {
    for (const state of pending) {
      if (!state.closed) {
        state.block = {
          id: state.id ?? `call-${state.index}`,
          name: state.name ?? '',
          arguments: state.arguments,
        };
        state.closed = true;
      }
    }
    decideReady();
  };
  function* flush() {
    let count = 0;
    while (count < queue.length) {
      const entry = queue[count];
      if (entry.state && entry.state.keep === undefined) break;
      count += 1;
      if (!entry.state || entry.state.keep) yield entry.chunk;
    }
    if (count > 0) queue.splice(0, count);
  }
  for await (const chunk of source) {
    if (typeof chunk.index === 'number' && !indices.has(chunk.index)) {
      indices.add(chunk.index);
      order.push(chunk.index);
    }
    let state = tools.get(chunk.index);
    const toolChunk = (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
      || chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-end' && chunk.block.type === 'tool-call');
    if (state?.closed) continue;
    if (toolChunk) {
      if (!state) {
        state = { index: chunk.index, arguments: '' };
        tools.set(chunk.index, state);
        pending.push(state);
      }
      queue.push({ chunk, state });
      if (chunk.type === 'tool-call-delta') {
        state.id = chunk.id;
        if (chunk.name !== undefined) state.name = chunk.name;
        state.arguments += chunk.argumentsDelta;
      } else if (chunk.type === 'block-end') {
        state.block = chunk.block;
        state.closed = true;
      }
      decideReady();
    } else if (chunk.type === 'finish') {
      settlePending();
      if (!['max-tokens', 'error', 'aborted'].includes(chunk.reason.kind)) validateCalls();
      finished = true;
      queue.push({ chunk: pruneReplay(chunk, order, dropped) });
    } else {
      queue.push({ chunk, state });
    }
    yield* flush();
  }
  settlePending();
  if (!finished) validateCalls();
  yield* flush();
}

export function guardToolCalls(options, next) {
  return uniqueToolCalls(next());
}
