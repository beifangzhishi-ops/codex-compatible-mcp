import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const short = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 240) : undefined;
const key = item => [Date.parse(item.updated_at) || 0, item.ccm_thread_id || item.conversation_id];
const compare = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

function addWorkspace(summary, route) {
  if (!route?.environment_id || !route.workspace_id) return;
  const workspace = { environment_id: route.environment_id, workspace_id: route.workspace_id,
    workspace_root: route.workspace_root, workspace_kind: route.workspace_kind,
    ...(route.workspace_kind === 'registered' ? { workspace_handle: route.workspace_handle } : {}) };
  if (!summary.workspaces.some(w => w.environment_id === workspace.environment_id && w.workspace_id === workspace.workspace_id && w.workspace_root === workspace.workspace_root)) summary.workspaces.push(workspace);
}

function update(summary, record) {
  if (record.timestamp) summary.updated_at = record.timestamp;
  if (record.event === 'call_started') {
    summary.tool_call_count++;
    const args = record.arguments || {};
    const call = { tool: record.tool, timestamp: record.timestamp,
      summary: short(args.cmd || args.path || args.source_path || args.action || args.share_url) };
    summary.first_call ||= call;
    summary.last_call = call;
  }
  if (record.event === 'call_finished') {
    addWorkspace(summary, record.route);
    addWorkspace(summary, record.route?.source);
    addWorkspace(summary, record.route?.target);
  }
}

function empty(meta) {
  return { source_type: 'ccm', ccm_thread_id: meta.thread_id, thread_id: meta.thread_id,
    created_at: meta.created_at, updated_at: meta.created_at, workspaces: [], tool_call_count: 0 };
}

// Cache only the compact summary. Cold histories are streamed one line at a time;
// a growing live log is never read into one large buffer by the catalog.
export class ThreadCatalog {
  constructor(stateDir) { this.stateDir = stateDir; this.cache = new Map(); }

  created(meta) { this.cache.set(meta.thread_id, { bytes: 0, summary: empty(meta) }); }

  appended(id, record, bytes) {
    const entry = this.cache.get(id);
    if (!entry) return;
    update(entry.summary, record);
    entry.bytes += bytes;
  }

  async summary(meta, memoryEvents) {
    const id = meta.thread_id;
    let cached = this.cache.get(id);
    if (!this.stateDir) {
      if (!cached) {
        cached = { bytes: 0, summary: empty(meta) };
        for (const event of memoryEvents || []) update(cached.summary, event);
        this.cache.set(id, cached);
      }
      return structuredClone(cached.summary);
    }
    const file = path.join(this.stateDir, id, 'events.jsonl');
    let size;
    try { size = (await fs.promises.stat(file)).size; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return empty(meta);
    }
    if (cached?.bytes === size) return structuredClone(cached.summary);
    const summary = empty(meta);
    if (size) {
      const stream = fs.createReadStream(file, { encoding: 'utf8', end: size - 1 });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let malformed = false;
      try {
        for await (const line of lines) {
          if (!line) continue;
          try { update(summary, JSON.parse(line)); } catch { malformed = true; }
        }
      } finally { lines.close(); stream.destroy(); }
      if (malformed) summary.incomplete_log = true;
    }
    // If an append occurred during the scan, do not install a stale cache.
    if ((await fs.promises.stat(file)).size === size) this.cache.set(id, { bytes: size, summary });
    return structuredClone(summary);
  }
}

function matchesWorkspace(w, query) {
  return !query || [w.workspace_id, w.workspace_root, w.workspace_handle].some(value => typeof value === 'string' && value.toLowerCase().includes(query.toLowerCase()));
}

export async function listConversationCatalog(runtime, args) {
  const source = args.source || 'all';
  const direction = args.sort_direction || 'desc';
  const limit = args.limit || 20;
  const filter = [source, args.environment_id || null, args.workspace || null, direction];
  let after = null;
  if (args.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8'));
      if (JSON.stringify(cursor.filter) !== JSON.stringify(filter) || !Array.isArray(cursor.after) ||
          cursor.after.length !== 2 || !Number.isFinite(cursor.after[0]) || typeof cursor.after[1] !== 'string') throw new Error();
      after = cursor.after;
    } catch { throw new Error('Stale or invalid thread/list cursor.'); }
  }
  const multiplier = direction === 'asc' ? 1 : -1;
  const eligible = item => !after || multiplier * compare(key(item), after) > 0;
  const items = [];
  const errors = [];
  const skippedRecords = [];
  let total = 0;
  let more = false;
  if (source === 'ccm' || source === 'all') {
    const store = runtime.threadStore;
    for (const meta of [...store.threads.values()]) {
      const item = await store.catalog.summary(meta, store.events.get(meta.thread_id));
      if ((args.environment_id || args.workspace) && !item.workspaces.some(w => (!args.environment_id || w.environment_id === args.environment_id) && matchesWorkspace(w, args.workspace))) continue;
      total++;
      if (eligible(item)) items.push(item);
    }
  }
  if (source !== 'ccm') {
    const environments = args.environment_id ? [runtime.environmentRegistry.resolve(args.environment_id)] : runtime.environmentRegistry.listPublic();
    const responses = await Promise.all(environments.map(async env => {
      if (!env.capabilities?.conversation) return { error: 'Conversation capability unavailable', environment_id: env.id };
      try {
        const response = await runtime.workerHub.call(env.id, 'conversation', {
          action: 'thread/list', environment_id: env.id, source,
          sort_direction: direction, limit, ...(after ? { after } : {}), ...(args.workspace ? { workspace: args.workspace } : {}),
        }, { timeoutMs: 150_000 });
        return { ...response, environment_id: env.id };
      } catch (error) { return { error: String(error?.message || error), environment_id: env.id }; }
    }));
    for (const response of responses) {
      if (response.error) { errors.push(response); continue; }
      items.push(...response.items);
      total += response.total;
      more ||= response.has_more;
      if (response.skipped) skippedRecords.push({ environment_id: response.environment_id, count: response.skipped });
    }
  }
  items.sort((a, b) => multiplier * compare(key(a), key(b)));
  more ||= items.length > limit;
  const page = items.slice(0, limit);
  return { source, items: page, total, returned: page.length,
    next_cursor: more && page.length ? Buffer.from(JSON.stringify({ filter, after: key(page.at(-1)) })).toString('base64url') : null,
    ...(errors.length || skippedRecords.length ? { partial: true } : {}),
    ...(errors.length ? { unavailable_workers: errors } : {}),
    ...(skippedRecords.length ? { skipped_records: skippedRecords } : {}) };
}
