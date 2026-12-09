import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const lanes = new Map();
const DEFAULT_PROVIDERS = ['xingchi'];

/**
 * Normalize the guard settings. Only the provider list survives: the earlier
 * learned turn budgets drove a local history packer that no longer exists, so
 * they were dropped rather than kept as settings that change nothing.
 * @param value - untrusted settings value.
 * @returns detached settings with a stable provider list.
 */
export function normalizeGuardSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  return {
    providers: Array.isArray(value.providers) && value.providers.every(item => typeof item === 'string' && item.trim())
      ? [...new Set(value.providers.map(item => item.trim()))] : [...DEFAULT_PROVIDERS],
  };
}

export function matchesGuardProvider(provider, settings) {
  return typeof provider === 'string' && settings.providers.some(name => (
    name === 'xingchi' ? provider.toLowerCase().includes('xingchi') : name === provider
  ));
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

export async function createGuardState(file, defaults = {}) {
  const document = await readDocument(file);
  let settings = normalizeGuardSettings(document.settings ?? defaults);
  return {
    get settings() { return structuredClone(settings); },
    async configure(next) {
      const normalized = normalizeGuardSettings(next);
      await inLane(file, async () => {
        // Rewrite the whole document so leftover learned-budget entries from
        // earlier versions are dropped instead of lingering on disk.
        await saveDocument(file, { version: 2, settings: normalized });
      });
      settings = normalized;
      return structuredClone(settings);
    },
  };
}
