import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ThreadStore } from '../src/controller/thread-store.mjs';
import { listConversationCatalog } from '../src/controller/thread-catalog.mjs';

const ts = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const route = (env, id) => ({ environment_id: env, workspace_id: id, workspace_root: `C:/work/${id}`, workspace_kind: 'registered', workspace_handle: 'handle-' + id });
function call(store, id, n, workspace, cmd) {
  store.append(id, { timestamp: ts(n), event: 'call_started', call_id: `call-${n}`, tool: 'exec_command', arguments: { cmd } });
  store.append(id, { timestamp: ts(n), event: 'call_finished', call_id: `call-${n}`, tool: 'exec_command', route: workspace, result: { content: [{ type: 'text', text: 'large result' }] } });
}

test('CCM catalog indexes complete and interrupted calls, all workspaces, and reloads persisted histories', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-catalog-'));
  try {
    const store = new ThreadStore({ stateDir: dir });
    const id = store.create();
    const other = store.create();
    call(store, id, 1, route('a', 'alpha'), 'first command');
    call(store, id, 2, { source: route('a', 'alpha'), target: route('b', 'beta') }, 'copy');
    call(store, other, 3, route('a', 'beta'), 'other');
    store.append(id, { timestamp: ts(4), event: 'call_started', call_id: 'interrupted', tool: 'exec_command', arguments: { cmd: 'x'.repeat(500) } });
    const runtime = { threadStore: new ThreadStore({ stateDir: dir }) };
    const result = await listConversationCatalog(runtime, { source: 'ccm' });
    assert.equal(result.total, 2);
    const item = result.items[0];
    assert.equal(item.ccm_thread_id, id);
    assert.equal(item.tool_call_count, 3);
    assert.equal(item.workspaces.length, 2);
    assert.equal(item.first_call.summary, 'first command');
    assert.equal(item.last_call.summary.length, 240);
    assert.equal(item.updated_at, ts(4));
    assert.doesNotMatch(JSON.stringify(item), /large result/);
    assert.deepEqual((await listConversationCatalog(runtime, { source: 'ccm', workspace: 'beta', environment_id: 'b' })).items.map(x => x.ccm_thread_id), [id]);
    assert.deepEqual((await listConversationCatalog(runtime, { source: 'ccm', workspace: 'beta', environment_id: 'a' })).items.map(x => x.ccm_thread_id), [other]);
    call(runtime.threadStore, other, 5, route('b', 'gamma'), 'new');
    const next = await listConversationCatalog(runtime, { source: 'ccm' });
    assert.equal(next.items[0].ccm_thread_id, other);
    assert.equal(next.items[0].tool_call_count, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('merged catalog paginates across connected Workers and CCM, with filter-bound cursors and partial errors', async () => {
  const store = new ThreadStore();
  const id = store.create();
  call(store, id, 3, route('a', 'alpha'), 'one');
  const rows = {
    a: [{ conversation_id: 'codex:a:1', source_type: 'codex-local', updated_at: ts(4) }, { conversation_id: 'share:a:2', source_type: 'gemini', updated_at: ts(1) }],
    b: [{ conversation_id: 'codex:b:1', source_type: 'codex-local', updated_at: ts(5) }, { conversation_id: 'share:b:2', source_type: 'chatgpt', updated_at: ts(4) }],
  };
  const environments = ['a', 'b', 'old'].map(id => ({ id, capabilities: { conversation: id !== 'old' } }));
  const runtime = { threadStore: store, environmentRegistry: { listPublic: () => environments, resolve: id => environments.find(e => e.id === id) }, workerHub: { async call(env, method, args) {
    assert.equal(method, 'conversation');
    assert.equal(args.action, 'thread/list');
    const all = rows[env];
    const ordered = [...all].sort((a,b) => (Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.conversation_id.localeCompare(b.conversation_id)) * (args.sort_direction === 'desc' ? -1 : 1));
    const filtered = ordered.filter(x => !args.after || (args.sort_direction === 'desc' ? Date.parse(x.updated_at) < args.after[0] || Date.parse(x.updated_at) === args.after[0] && x.conversation_id < args.after[1] : Date.parse(x.updated_at) > args.after[0] || Date.parse(x.updated_at) === args.after[0] && x.conversation_id > args.after[1]));
    return { items: filtered.slice(0,args.limit), total: all.length, has_more: filtered.length > args.limit, skipped: env === 'b' ? 1 : 0 };
  } } };
  const found = [];
  let cursor;
  do {
    const result = await listConversationCatalog(runtime, { limit: 2, cursor });
    assert.equal(result.total, 5);
    assert.equal(result.partial, true);
    assert.equal(result.unavailable_workers[0].environment_id, 'old');
    assert.deepEqual(result.skipped_records, [{ environment_id: 'b', count: 1 }]);
    found.push(...result.items.map(x => x.conversation_id || x.ccm_thread_id));
    cursor = result.next_cursor;
    if (cursor) await assert.rejects(listConversationCatalog(runtime, { source: 'ccm', cursor }), /cursor/);
  } while (cursor);
  assert.deepEqual(found, ['codex:b:1', 'share:b:2', 'codex:a:1', id, 'share:a:2']);
});
