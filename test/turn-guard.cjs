const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

async function main() {
  const { normalizeGuardOptions, countGuardTurns, prepareGuardRequest } = await import(pathToFileURL(path.resolve(__dirname, '../turn-guard.js')).href)
  let sequence = 0
  const text = text => ({ type: 'text', text })
  const message = (role, content, source) => ({ id: `m${sequence++}`, role, content: typeof content === 'string' ? [text(content)] : content, source: source ?? { kind: role === 'assistant' ? 'model' : role } })
  const user = value => message('user', value)
  const assistant = value => message('assistant', value)
  const context = value => message('user', value, { kind: 'fixture-context' })
  const call = id => ({ type: 'tool-call', id, name: 'fixture', arguments: '{}' })
  const result = id => ({ ...message('tool', 'result', { kind: 'tool', callId: id }), toolCallId: id })
  const archive = m => m.source?.kind === 'dsh-codex-compact-turn-archive'
  const records = m => JSON.parse(m.content[0].text.split('\n').slice(1).join('\n')).records
  const config = { maxTurns: 2, maxModelTurns: 2, recentModelTurns: 0, contextCompression: false }
  let checks = 0
  const check = (name, fn) => { fn(); checks++; console.log(`PASS ${name}`) }
  check('strict config defaults, integer ranges and unknown fields', () => {
    const normalized = normalizeGuardOptions({ maxTurns: 1, maxModelTurns: '2', maxInputBytes: 0, summaryMaxChars: 511, recentModelTurns: -1, historyPacking: 'false', contextCompression: false, extra: true })
    assert.deepEqual(normalized, { maxTurns: 15, maxModelTurns: 15, maxInputBytes: 196608, summaryMaxChars: 16000, recentModelTurns: 6, historyPacking: true, contextCompression: false })
    assert.equal(normalizeGuardOptions({ maxTurns: 0, maxModelTurns: 0 }).maxTurns, 0)
  })
  check('native user and independent text/reasoning/tool model item counting', () => {
    assert.deepEqual(countGuardTurns([context('context'), user('real'), assistant([text('a'), text('b'), { type: 'reasoning', text: 'r' }, text('c'), call('a'), call('b')])]), { user: 2, model: 6 })
  })
  check('small request unchanged and disabled guard returns exact options', () => {
    const options = { messages: [user('hi')] }
    assert.equal(prepareGuardRequest(options).options, options)
    assert.equal(prepareGuardRequest({ messages: Array.from({ length: 20 }, () => context('old')) }, { historyPacking: false }).changed, false)
  })
  check('lossless archives preserve full JSON, replay state and input immutability', () => {
    const a = assistant('old answer'); a.source.replayState = { signature: 'signed', blocks: [{ text: 'opaque' }] }
    const options = { messages: [context('one'), a, context('two'), assistant('two'), context('three'), assistant('three'), user('current')], tools: [{ name: 'active', parameters: { type: 'object' } }] }
    const original = JSON.stringify(options)
    const freeze = value => { Object.freeze(value); for (const v of Object.values(value)) if (v && typeof v === 'object' && !Object.isFrozen(v)) freeze(v) }; freeze(options)
    const prepared = prepareGuardRequest(options, config)
    assert.equal(JSON.stringify(options), original)
    assert.deepEqual(records(prepared.options.messages[0]), options.messages.slice(0, -1))
    assert.equal(prepared.options.messages.at(-1), options.messages.at(-1))
    assert.equal(prepared.options.tools, options.tools)
    assert.equal(prepared.stats.lossy, false)
    assert.deepEqual(prepared.stats.afterTurns, { user: 2, model: 0 })
  })
  check('directives retain role and position; current input stays while completed output archives', () => {
    const system = message('system', 's'), developer = message('developer', 'd'), current = user('current'), after = assistant('new')
    const options = { messages: [system, context('a'), context('b'), developer, context('c'), current, after] }
    const output = prepareGuardRequest(options, config).options.messages
    assert.equal(output[0], system)
    assert.equal(output[2], developer)
    assert.equal(output.at(-2), current)
    assert.ok(output.filter(archive).flatMap(records).some(m => m.id === after.id))
  })
  check('anonymous request user input is protected', () => {
    const current = { role: 'user', content: [text('anonymous')] }
    const output = prepareGuardRequest({ messages: [user('old'), context('a'), context('b'), current] }, config).options.messages
    assert.equal(output.at(-1), current)
  })
  check('all media and unknown extension blocks preserve entire native messages', () => {
    const media = ['image', 'file', 'audio', 'video', 'custom'].map(type => message('user', [{ type, attachment: { id: type } }], { kind: 'context' }))
    const output = prepareGuardRequest({ messages: [context('a'), ...media, context('b'), user('current')] }, config).options.messages
    media.forEach(m => assert.ok(output.includes(m)))
  })
  check('closed tool components archive together', () => {
    const a = assistant([text('calling'), call('closed')]), r = result('closed')
    const output = prepareGuardRequest({ messages: [context('old'), a, r, context('extra'), user('current')] }, config).options.messages
    const stored = output.filter(archive).flatMap(records)
    assert.ok(stored.some(m => m.id === a.id)); assert.ok(stored.some(m => m.id === r.id))
    assert.ok(!output.includes(a)); assert.ok(!output.includes(r))
  })
  check('unfinished tool calls stay native without dependency conflict', () => {
    const pending = assistant([call('unfinished')])
    const prepared = prepareGuardRequest({ messages: [context('a'), context('b'), user('current'), pending] }, config)
    assert.ok(prepared.options.messages.includes(pending))
    assert.ok(!prepared.stats.diagnostic.includes('dependency_conflict'))
    assert.equal(prepared.changed, true)
  })
  check('malformed tool dependencies skip the complete transformation', () => {
    for (const pair of [[result('orphan')], [assistant([call('same')]), assistant([call('same')]), result('same')], [result('reverse'), assistant([call('reverse')])], [assistant([call('mismatch')]), { ...result('mismatch'), toolCallId: 'different' }]]) {
      const options = { messages: [context('a'), ...pair, context('b'), user('current')] }
      const prepared = prepareGuardRequest(options, config)
      assert.equal(prepared.options, options)
      assert.equal(prepared.changed, false)
      assert.ok(prepared.stats.diagnostic.includes('dependency_conflict'))
    }
  })
  check('media or current input couples whole completed tool component', () => {
    const a = assistant([call('media')]), r = result('media'); r.content.push({ type: 'image', attachment: { id: 'image' } })
    const output = prepareGuardRequest({ messages: [context('a'), a, r, context('b'), user('current')] }, config).options.messages
    assert.ok(output.includes(a)); assert.ok(output.includes(r))
    const a2 = assistant([call('current')]), u = user('interleaved'), r2 = result('current')
    const out2 = prepareGuardRequest({ messages: [context('a'), context('b'), a2, u, r2] }, config).options.messages
    assert.ok(out2.includes(a2)); assert.ok(out2.includes(r2))
  })
  check('learned model zero archives every eligible assistant item', () => {
    const prepared = prepareGuardRequest({ messages: [context('a'), assistant('a'), assistant('b'), user('current')] }, { learnedMaxModelTurns: 0 })
    assert.equal(prepared.stats.afterTurns.model, 0)
    assert.equal(prepared.stats.withinBudget, true)
  })
  check('zero configured turn budgets disable only proactive limits', () => {
    const options = { messages: Array.from({ length: 30 }, (_, i) => i % 2 ? assistant('a') : context('b')).concat(user('current')) }
    assert.equal(prepareGuardRequest(options, { maxTurns: 0, maxModelTurns: 0 }).changed, false)
    const prepared = prepareGuardRequest(options, { maxTurns: 0, maxModelTurns: 0, learnedMaxModelTurns: 0, learnedMaxTurns: 2 })
    assert.equal(prepared.changed, true)
    assert.deepEqual(prepared.stats.afterTurns, { user: 2, model: 0 })
    assert.equal(prepared.stats.withinBudget, true)
  })
  check('one current user can run hundreds of completed tool cycles', () => {
    const current = user('complete a long task'), injected = context('runtime context')
    const cycles = Array.from({ length: 120 }, (_, i) => [assistant([call(`cycle-${i}`)]), result(`cycle-${i}`)]).flat()
    const pending = assistant([call('pending-final')])
    const prepared = prepareGuardRequest({ messages: [current, ...cycles, injected, pending] })
    assert.equal(prepared.stats.withinBudget, true)
    assert.ok(prepared.stats.afterTurns.model <= 15)
    assert.ok(prepared.options.messages.includes(current))
    assert.ok(prepared.options.messages.includes(injected))
    assert.ok(prepared.options.messages.includes(pending))
    assert.ok(prepared.stats.packedMessages > 200)
    assert.ok(!prepared.stats.diagnostic.includes('dependency_conflict'))
  })
  check('recent completed outputs yield progressively to byte budget', () => {
    const current = user('do work'), older = assistant('huge'.repeat(5000)), newest = assistant('keep this newest output')
    const options = { messages: [current, older, newest] }
    const prepared = prepareGuardRequest(options, { maxInputBytes: 4096, recentModelTurns: 6 })
    assert.equal(prepared.stats.withinBudget, true)
    assert.equal(prepared.stats.lossy, true)
    assert.ok(prepared.options.messages.includes(current))
    assert.ok(!prepared.options.messages.includes(older))
    assert.ok(prepared.options.messages.includes(newest))
    const huge = assistant('latest huge'.repeat(5000))
    const allYield = prepareGuardRequest({ messages: [current, older, huge] }, { maxInputBytes: 4096 })
    assert.equal(allYield.stats.withinBudget, true)
    assert.ok(!allYield.options.messages.includes(huge))
    const lossless = prepareGuardRequest(options, { maxInputBytes: 4096, contextCompression: false })
    assert.equal(lossless.stats.lossy, false)
    assert.equal(lossless.stats.withinBudget, false)
  })
  check('byte budget counts schemas and serializable request config; never trims tools', () => {
    const tools = [{ name: 'large', description: 'schema'.repeat(1000), parameters: {} }]
    const options = { messages: [context('old'.repeat(10000)), user('current')], tools, toolHistory: { tools, updates: [] }, temperature: 0.3, signal: new AbortController().signal }
    const prepared = prepareGuardRequest(options, { maxInputBytes: 4096, recentModelTurns: 0 })
    assert.equal(prepared.options.tools, tools)
    assert.equal(prepared.options.toolHistory, options.toolHistory)
    assert.equal(prepared.stats.withinBudget, false)
    assert.ok(prepared.stats.diagnostic.includes('protected_over_budget'))
    const { signal, ...serializable } = prepared.options
    assert.equal(prepared.stats.afterBytes, Buffer.byteLength(JSON.stringify(serializable)))
  })
  check('bounded lossy excerpt fits bytes and clearly marks omission', () => {
    const options = { messages: [context('大型文本'.repeat(10000)), assistant('old'), user('current')] }
    const prepared = prepareGuardRequest(options, { maxInputBytes: 4096, recentModelTurns: 0 })
    assert.ok(prepared.stats.afterBytes <= 4096)
    assert.equal(prepared.stats.lossy, true)
    assert.ok(JSON.stringify(prepared.options.messages).includes('OMITTED'))
    assert.ok(!JSON.stringify(prepared.options.messages).includes('semantic summary]\\n'))
    assert.equal(prepared.options.messages.at(-1), options.messages.at(-1))
  })
  check('lossy excerpts skip replay ciphertext and reasoning while sampling late records', () => {
    const cipher = 'CIPHERTEXT_SENTINEL_' + 'x'.repeat(20000)
    const old = assistant([{ type: 'reasoning', text: 'PRIVATE_REASONING_SENTINEL'.repeat(1000) }, { type: 'text', text: 'ASSISTANT_HEAD ' + 'a'.repeat(6000) + ' ASSISTANT_TAIL', signature: 'BLOCK_SIGNATURE_SENTINEL' }])
    old.source.replayState = { encrypted: cipher, signature: 'REPLAY_SIGNATURE_SENTINEL' }
    const invoked = assistant([call('excerpt-tool')])
    invoked.content[0].name = 'important_tool'
    invoked.content[0].arguments = '{"marker":"ARGUMENT_MARKER"}'
    const tool = result('excerpt-tool')
    tool.content = [text('TOOL_HEAD_MARKER ' + 't'.repeat(6000) + ' TOOL_TAIL_MARKER')]
    const historicalUser = user('USER_HEAD_MARKER ' + 'u'.repeat(6000) + ' USER_TAIL_MARKER')
    const current = user('current')
    const options = { messages: [old, invoked, tool, historicalUser, current] }
    const prepared = prepareGuardRequest(options, { maxInputBytes: 4096, summaryMaxChars: 512, recentModelTurns: 0 })
    assert.equal(prepared.stats.lossy, true)
    assert.equal(prepared.stats.withinBudget, true)
    const stored = prepared.options.messages.filter(archive).flatMap(records)
    const excerpt = stored.map(record => record.excerpt ?? '').join('\n')
    for (const marker of ['ASSISTANT_HEAD', 'ASSISTANT_TAIL', 'important_tool', 'ARGUMENT_MARKER', 'TOOL_HEAD_MARKER', 'TOOL_TAIL_MARKER', 'USER_HEAD_MARKER', 'USER_TAIL_MARKER']) assert.ok(excerpt.includes(marker), marker)
    const preparedJson = JSON.stringify(prepared.options)
    for (const marker of ['CIPHERTEXT_SENTINEL', 'PRIVATE_REASONING_SENTINEL', 'BLOCK_SIGNATURE_SENTINEL', 'REPLAY_SIGNATURE_SENTINEL', 'replayState']) assert.ok(!preparedJson.includes(marker), marker)
    stored.forEach(record => assert.ok(record.excerpt.length <= 512))
    const lossless = prepareGuardRequest(options, { maxInputBytes: 4096, recentModelTurns: 0, contextCompression: false })
    const full = lossless.options.messages.filter(archive).flatMap(records)
    assert.deepEqual(full, options.messages.slice(0, -1))
    assert.equal(full[0].source.replayState.encrypted, cipher)
  })
  check('disabled context compression remains lossless even above byte budget', () => {
    const options = { messages: [context('huge'.repeat(10000)), user('current')] }
    const prepared = prepareGuardRequest(options, { maxInputBytes: 4096, contextCompression: false })
    assert.equal(prepared.stats.lossy, false)
    assert.equal(prepared.stats.withinBudget, false)
    assert.deepEqual(records(prepared.options.messages[0]), [options.messages[0]])
  })
  check('repacking expands known archives without nested message wrappers', () => {
    let options = { messages: [context('a'), context('b'), context('c'), user('current')] }
    const original = options.messages.slice()
    options = prepareGuardRequest(options, config).options
    options = { ...options, messages: [...options.messages, context('new'), user('next')] }
    const again = prepareGuardRequest(options, config)
    const saved = again.options.messages.filter(archive).flatMap(records)
    assert.ok(!saved.some(archive))
    original.forEach(m => assert.ok(saved.some(r => r.id === m.id)))
    let big = { messages: [context('very large text'.repeat(10000)), user('now')] }
    for (let i = 0; i < 8; i++) {
      big = prepareGuardRequest(big, { maxInputBytes: 4096, recentModelTurns: 0 }).options
      big = { ...big, messages: [...big.messages, context('new'.repeat(1000)), user('next')] }
    }
    const output = prepareGuardRequest(big, { maxInputBytes: 4096, recentModelTurns: 0 })
    assert.ok(output.stats.afterBytes <= 4096)
    assert.ok(!output.options.messages.filter(archive).flatMap(records).some(archive))
  })
  check('protected input alone over budget is retained unchanged', () => {
    const current = user('protected'.repeat(2000))
    const options = { messages: [current] }
    const prepared = prepareGuardRequest(options, { maxInputBytes: 4096 })
    assert.equal(prepared.options, options)
    assert.equal(prepared.stats.withinBudget, false)
    assert.ok(prepared.stats.diagnostic.includes('protected_over_budget'))
  })
  console.log(`${checks} turn guard checks passed`)
}
module.exports = main
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
