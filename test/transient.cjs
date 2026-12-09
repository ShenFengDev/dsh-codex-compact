const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

module.exports = async function verifyTransientClassification() {
  const root = path.resolve(__dirname, '..');
  const { isTransientUpstream } = await import(pathToFileURL(path.join(root, 'index.js')).href);

  // These must retry: the request never produced an answer and a later attempt
  // normally succeeds. Each one is a wording that actually reached this plugin
  // or its gateway, so a break here means a real user loop.
  const retryable = [
    'do_request_failed: upstream error: do request failed (request id: 202612091217508373230258268d9d6FmvVoWLU)',
    'upstream_error: Upstream HTTP/2 stream failed',
    'idle stream reset: HTTP/2 stream failed',
    'stream error: RST_STREAM with code 2',
    'connection GOAWAY received before response',
    'upstream request failed',
    'service unavailable',
    '429 Too Many Requests',
    'rate limit exceeded',
    'network error',
    'read ECONNRESET',
    'connect ETIMEDOUT',
    'pi-ai stream idle timeout after 300000ms',
    'stream ended before a terminal response event',
  ];
  for (const text of retryable) {
    assert.equal(isTransientUpstream(new Error(text)), true, `should retry: ${text}`);
  }

  // These must not retry: a retry would loop on a deterministic failure.
  const permanent = [
    'xingchi API error (400): session_turn_limit_exceeded',
    'summarization produced no text summary content',
    'invalid justification: expected a non-empty sentence',
    'session/fork-unavailable',
    'compaction changed selected span',
    'UNSUPPORTED_OPTION: maxTokens',
    'token meter: assistant/message at seq 1 has no matching step/start event',
    'agent has no provider/model set',
  ];
  for (const text of permanent) {
    assert.equal(isTransientUpstream(new Error(text)), false, `should not retry: ${text}`);
  }

  // Nested causes are walked, so a wrapper cannot hide a transient failure.
  const nested = new Error('compaction failed', { cause: new Error('service unavailable') });
  assert.equal(isTransientUpstream(nested), true, 'a transient cause inside a wrapper still retries');
  console.log('PASS transient classification retries transport and gateway failures only');
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
