import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeJsonAtomicSync } from './json-state.mjs';
import { ThreadCatalog } from './thread-catalog.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const scope = new AsyncLocalStorage();
export const currentThreadId = () => scope.getStore()?.threadId;
export const inThread = (threadId, callback) => scope.run({ threadId }, callback);

// Store complete tool payloads, excluding protocol/card secrets and ephemeral
// authorization credentials. Never log the verification input itself.
export function logPayload(value, tool = '') {
  return JSON.parse(JSON.stringify(value ?? null, (key, item) => {
    if (['approval_nonce', 'full_access_grant_id', 'verification_nonce'].includes(key) ||
        (tool === 'import_chatgpt_file' && key === 'download_url') ||
        (tool === 'submit_verification_input' && key === 'value')) return '[redacted]';
    return item;
  }));
}

export class ThreadStore {
  constructor({ stateDir = null } = {}) {
    this.stateDir = stateDir;
    this.threads = new Map();
    this.contexts = new Map();
    this.events = new Map();
    this.references = new Map();
    this.pendingContexts = new Map();
    this.catalog = new ThreadCatalog(stateDir);
    if (stateDir) {
      fs.mkdirSync(stateDir, { recursive: true });
      for (const id of fs.readdirSync(stateDir)) {
        if (!UUID.test(id)) continue;
        const file = path.join(stateDir, id, 'meta.json');
        if (!fs.existsSync(file)) continue;
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (meta.thread_id !== id) throw new Error('Invalid CCM thread metadata: ' + id);
        this.threads.set(id, meta);
        for (const context of Object.values(meta.projectless || {})) this.contexts.set(context.workspace_handle, context);
        for (const reference of meta.references || []) this.references.set(reference, id);
      }
    }
  }

  #save(meta) {
    if (this.stateDir) writeJsonAtomicSync(path.join(this.stateDir, meta.thread_id, 'meta.json'), meta);
  }

  create() {
    const id = randomUUID();
    const now = new Date().toISOString();
    const meta = { thread_id: id, created_at: now, updated_at: now, default_handle: null, projectless: {}, references: [] };
    this.#save(meta);
    this.threads.set(id, meta);
    this.catalog.created(meta);
    return id;
  }

  get(id) {
    const meta = this.threads.get(id);
    if (!meta) throw new Error('Unknown thread_id: ' + id);
    return meta;
  }

  bindDefault(id, handle) {
    const meta = this.get(id);
    if (meta.default_handle) return;
    meta.default_handle = handle;
    this.#save(meta);
  }

  async projectless(id, environmentId, create) {
    const meta = this.get(id);
    const existing = Object.values(meta.projectless).find(item => item.environment_id === environmentId);
    if (existing) return existing;
    const key = JSON.stringify([id, environmentId]);
    if (this.pendingContexts.has(key)) return this.pendingContexts.get(key);
    const pending = (async () => {
      const workspace = await create();
      const handle = Object.keys(meta.projectless).length === 0 ? id : randomUUID();
      const context = { workspace_handle: handle, environment_id: environmentId,
        workspace_id: workspace.workspace_id, workspace_kind: 'projectless',
        workspace_root: workspace.root, created_at: new Date().toISOString() };
      meta.projectless[handle] = context;
      this.#save(meta);
      this.contexts.set(handle, context);
      return context;
    })();
    this.pendingContexts.set(key, pending);
    try { return await pending; } finally { this.pendingContexts.delete(key); }
  }

  append(id, event) {
    const meta = this.get(id);
    const record = { timestamp: new Date().toISOString(), ...event };
    const line = JSON.stringify(record) + '\n';
    if (this.stateDir) {
      fs.appendFileSync(path.join(this.stateDir, id, 'events.jsonl'), line, { encoding: 'utf8', mode: 0o600 });
    } else {
      if (!this.events.has(id)) this.events.set(id, []);
      this.events.get(id).push(record);
    }
    meta.updated_at = record.timestamp;
    this.catalog.appended(id, record, Buffer.byteLength(line));
    // Last activity is recoverable from the log; no per-call metadata rewrite.
    return record;
  }

  read(id, { cursor = '0', limit = 20, sort_direction = 'asc', mode = 'full' } = {}) {
    const meta = this.get(id);
    const file = this.stateDir && path.join(this.stateDir, id, 'events.jsonl');
    let events = file && fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line, index, lines) => {
          try { return JSON.parse(line); } catch (error) { if (index !== lines.length - 1) throw error; return { event: 'incomplete_record' }; }
        })
      : [...(this.events.get(id) || [])];
    const updated = events.at(-1)?.timestamp || meta.updated_at;
    if (sort_direction === 'desc') events.reverse();
    const start = Number(cursor);
    if (!Number.isSafeInteger(start) || start < 0 || start > events.length) throw new Error('Invalid thread cursor');
    const page = events.slice(start, start + limit);
    return { thread_id: id, created_at: meta.created_at, updated_at: updated, total: events.length,
      events: mode === 'text' ? page.map(({ timestamp, event, call_id, tool, status, duration_ms }) => ({ timestamp, event, call_id, tool, status, duration_ms })) : page,
      next_cursor: start + page.length < events.length ? String(start + page.length) : null };
  }

  remember(id, value) {
    const meta = this.get(id);
    let changed = false;
    for (const key of ['approval_id', 'request_id', 'transfer_id']) {
      if (typeof value?.[key] !== 'string') continue;
      const reference = key + ':' + value[key];
      if (this.references.has(reference)) continue;
      this.references.set(reference, id);
      (meta.references ||= []).push(reference);
      changed = true;
    }
    if (changed) this.#save(meta);
  }

  export(id, format) {
    this.get(id);
    if (!this.stateDir) throw new Error('Thread exports require persistent storage.');
    const file = path.join(this.stateDir, id, 'events.jsonl');
    const events = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const destination = path.join(this.stateDir, id, `export.${format === 'md' ? 'md' : 'json'}`);
    const content = format === 'md' ? '# CCM Thread ' + id + '\n\n' + events.split('\n').filter(Boolean).map(line => '```json\n' + line + '\n```').join('\n\n') : JSON.stringify(events.split('\n').filter(Boolean).map(line => JSON.parse(line)), null, 2);
    fs.writeFileSync(destination, content, { encoding: 'utf8', mode: 0o600 });
    return { ccm_thread_id: id, controller_path: destination, format, byte_length: Buffer.byteLength(content) };
  }

  referencedThread(args) {
    for (const key of ['approval_id', 'request_id', 'transfer_id']) {
      const id = this.references.get(key + ':' + args[key]);
      if (id) return id;
    }
    return null;
  }
}
