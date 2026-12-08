import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const TTL = 60 * 60 * 1000;
const lanes = new Map();
const scopeOf = (provider, model) => createHash('sha256').update(JSON.stringify([provider, model])).digest('hex');

/** Turn-budget settings that survive in the state file. */
const DEFAULTS = Object.freeze({ maxTurns: 15, maxModelTurns: 15 });
const LIMITS = { maxTurns: [2, 10000], maxModelTurns: [2, 10000] };

export function normalizeGuardOptions(input = {}) {
  const result = { ...DEFAULTS };
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const value = input?.[key];
    if (Number.isInteger(value) && ((value >= min && value <= max) || value === 0)) result[key] = value;
  }
  return result;
}

export function normalizeGuardSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  return {
    ...normalizeGuardOptions(value),
    providers: Array.isArray(value.providers) && value.providers.every(item => typeof item === 'string' && item.trim())
      ? [...new Set(value.providers.map(item => item.trim()))] : ['xingchi'],
  };
}

export function matchesGuardProvider(provider, settings) {
  return typeof provider === 'string' && settings.providers.some(name => (
    name === 'xingchi' ? provider.toLowerCase().includes('xingchi') : name === provider
  ));
}

export function turnFeedback(failure, sent) {
  let error = failure;
  const text = typeof failure === 'string' ? failure : failure?.message ?? '';
  if (typeof text === 'string') {
    const at = text.indexOf('{');
    if (at >= 0) {
      try {
        const parsed = JSON.parse(text.slice(at));
        error = parsed.error ?? parsed;
      } catch {}
    }
  }
  if (error?.error && typeof error.error === 'object') error = error.error;
  if (error?.code !== 'session_turn_limit_exceeded' && !/session_turn_limit_exceeded/.test(text)) return null;
  const number = keys => keys.map(key => error?.[key]).find(value => Number.isSafeInteger(value) && value >= 0);
  const modelLimit = number(['max_model_turns', 'maxModelTurns', 'model_turn_limit']);
  if (modelLimit !== undefined) return { metric: 'model', limit: Math.max(0, modelLimit - 5) };
  const userLimit = number(['max_turns', 'maxTurns', 'user_turn_limit', 'max_user_turns']);
  if (userLimit !== undefined) return { metric: 'user', limit: Math.max(1, userLimit) };
  const message = [text, error?.message, error?.detail].filter(part => typeof part === 'string').join(' ');
  const modelCount = /(?:已回复\s*|reached\s+|replied\s+)(\d+)\s*(?:轮|model\s+turns?)/i.exec(message);
  if (modelCount && sent.model > 0) {
    const rejected = Number(modelCount[1]);
    if (rejected > 0) return { metric: 'model', limit: Math.floor(Math.min(rejected, sent.model) / 2) };
  }
  const userCount = /(?:最多\s*|至多\s*|user\s+turn\s+limit\s*[:=]?\s*)(\d+)\s*(?:轮|turns?)?/i.exec(message);
  return userCount ? { metric: 'user', limit: Math.max(1, Number(userCount[1])) } : null;
}

function inLane(file, operation) {
  const task = (lanes.get(file) ?? Promise.resolve()).catch(() => {}).then(operation);
  lanes.set(file, task);
  return task.finally(() => { if (lanes.get(file) === task) lanes.delete(file); });
}

async function readDocument(file) {
  try {
    const text = await readFile(file, 'utf8');
    if (text.length > 1024 * 1024) return {};
    const document = JSON.parse(text);
    return document && typeof document === 'object' && !Array.isArray(document) ? document : {};
  } catch { return {}; }
}

async function saveDocument(file, document) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(document, null, 2), { encoding: 'utf8', flag: 'wx' });
    await rename(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}

const validEntry = (entry, now) => entry && /^[a-f0-9]{64}$/.test(entry.scope)
  && Number.isSafeInteger(entry.limit) && entry.limit >= 0
  && (entry.metric === 'user' ? entry.limit >= 1 : entry.metric === 'model')
  && Number.isFinite(entry.observedAt) && entry.observedAt <= now + 60_000 && now - entry.observedAt < TTL;

export async function createGuardState(file, defaults = {}, clock = Date.now) {
  const document = await readDocument(file);
  let settings = normalizeGuardSettings(document.settings ?? defaults);
  let entries = (Array.isArray(document.entries) ? document.entries : []).filter(entry => validEntry(entry, clock()));
  return {
    get settings() { return structuredClone(settings); },
    limits(provider, model) {
      const scope = scopeOf(provider, model);
      return Object.fromEntries(entries.filter(entry => entry.scope === scope && validEntry(entry, clock()))
        .map(entry => [entry.metric === 'model' ? 'learnedMaxModelTurns' : 'learnedMaxTurns', entry.limit]));
    },
    async configure(next) {
      const normalized = normalizeGuardSettings(next);
      await inLane(file, async () => {
        const current = await readDocument(file);
        await saveDocument(file, { ...current, version: 1, settings: normalized });
      });
      settings = normalized;
      return structuredClone(settings);
    },
    async observe(provider, model, failure, sent) {
      const feedback = turnFeedback(failure, sent);
      if (!feedback) return null;
      const scope = scopeOf(provider, model);
      const previous = entries.find(entry => entry.scope === scope && entry.metric === feedback.metric && validEntry(entry, clock()));
      const next = { scope, ...feedback, observedAt: clock() };
      if (previous && previous.limit <= next.limit) Object.assign(next, previous);
      entries = entries.filter(entry => !(entry.scope === scope && entry.metric === next.metric));
      entries.push(next);
      try {
        await inLane(file, async () => {
          const current = await readDocument(file);
          const persisted = (Array.isArray(current.entries) ? current.entries : []).filter(entry => validEntry(entry, clock()));
          const prior = persisted.find(entry => entry.scope === scope && entry.metric === next.metric);
          const selected = prior && prior.limit <= next.limit ? prior : next;
          const combined = persisted.filter(entry => !(entry.scope === scope && entry.metric === next.metric));
          combined.push(selected);
          await saveDocument(file, { ...current, version: 1, entries: combined });
          entries = combined;
        });
      } catch {}
      return feedback;
    },
  };
}
