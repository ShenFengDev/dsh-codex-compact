const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  if (!process.argv[2]) throw new Error('Pass the exact session.v4.jsonl.zstd path.');
  const file = path.resolve(process.argv[2]);
  const stat = fs.statSync(file);
  if (stat.size > 32 * 1024 * 1024) throw new Error('Session log exceeds the 32 MiB inspection limit.');
  const anchor = process.env.DSH_INSTALL_DIR;
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [anchor] })).href);
  const [{ Context }, { JsonlSessionPersistence }, { Session }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session-persistence-jsonl'), load('@deepseek-ai/dsh-session'),
  ]);
  const ctx = new Context();
  try {
    const persistence = new JsonlSessionPersistence(ctx, { root: path.resolve(file, '..', '..', '..'), compression: 'zstd' });
    const stored = await persistence.readStoredLog(file, path.basename(path.dirname(file)));
    const boundary = process.argv[3] === undefined ? stored.events.length : Number(process.argv[3]);
    if (!Number.isSafeInteger(boundary) || boundary < 0 || boundary > stored.events.length) throw new Error('Invalid exclusive event boundary.');
    const events = stored.events.slice(0, boundary);
    const session = Session.create(stored.meta.id, events, stored.meta, Math.min(boundary, stored.inheritedEventCount));
    const messages = session.deriveMessages();
    const summary = {
      id: stored.meta.id, parent: stored.meta.parentSession, modified: new Date(stat.mtimeMs).toISOString(),
      inherited: stored.inheritedEventCount, events: events.length, tornTail: stored.tornTruncateTo,
      lineage: events.filter(event => event.type === 'session/end-seed').slice(-3).map(event => ({ seq: event.seq, ...event.data })),
      ownStart: events.slice(stored.inheritedEventCount, stored.inheritedEventCount + 18).map(event => ({ seq: event.seq, type: event.type, time: event.time, source: event.data?.source?.kind })),
      counts: {}, compactions: [], endings: [], commands: [], requests: [],
      surface: { messages: messages.length, assistants: messages.filter(message => message.role === 'assistant').length, roles: {} },
    };
    for (const message of messages) summary.surface.roles[message.role] = (summary.surface.roles[message.role] ?? 0) + 1;
    for (const event of events) {
      summary.counts[event.type] = (summary.counts[event.type] ?? 0) + 1;
      if (event.type.startsWith('compaction/') || (typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace')) {
        summary.compactions.push({ seq: event.seq, type: event.type, time: event.time, nextType: stored.events[event.seq + 1]?.type, op: event.surfaceOp, sources: event.sourceEventSeqs?.length, inherited: event.seq < stored.inheritedEventCount, fields: Object.keys(event.data ?? {}), source: event.data?.source?.kind });
      }
      if (event.type === 'turn/end') summary.endings.push({ seq: event.seq, time: event.time, kind: event.data.reason.kind, turn: event.data.turn, code: event.data.reason.error?.code, turnLimit: /session_turn_limit_exceeded/.test(event.data.reason.error?.message ?? '') });
      if (event.type === 'command/run' || event.type === 'command/done') summary.commands.push({ seq: event.seq, type: event.type, commandId: event.data.commandId, name: event.data.name, result: event.data.result?.kind });
      if (event.type === 'request/header') summary.requests.push({ seq: event.seq, provider: event.data.header.config.provider, model: event.data.header.config.model });
    }
    summary.endings = summary.endings.slice(-6);
    summary.compactions = summary.compactions.slice(-12);
    summary.commands = summary.commands.slice(-10);
    summary.requests = summary.requests.slice(-3);
    console.log(JSON.stringify(summary));
  } finally { await ctx.fiber.dispose(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
