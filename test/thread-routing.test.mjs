import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { ThreadStore, currentThreadId } from '../src/controller/thread-store.mjs';
import { WorkspaceHandleManager } from '../src/controller/workspace-handle-manager.mjs';
import { ToolRegistry } from '../src/tools/tool-registry.mjs';

test('thread routing, cross-worker overrides, process ownership, full logs and reload', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-thread-'));
  try {
    let created = 0;
    const environmentRegistry = { resolve: id => ({ id: id || 'a' }) };
    const workerHub = { async call(id, method) {
      assert.equal(method, 'create_projectless_workspace');
      created++;
      return { kind: 'projectless', workspace_id: 'scratch-' + created, root: root + '/' + id + '/' + created };
    } };
    const makeManager = () => new WorkspaceHandleManager({ environmentRegistry, workerHub, stateFile: path.join(root, 'handles.json') });
    const manager = makeManager();
    const first = manager.createRegistered('a', { kind: 'registered', workspace_id: 'first', root: root + '/first' });
    const second = manager.createRegistered('b', { kind: 'registered', workspace_id: 'second', root: root + '/second' });
    const store = manager.threadStore;
    const sessions = new Map();
    const registry = new ToolRegistry({ threadStore: store, workspaceHandleManager: manager, processManager: { sessionMetadata: id => sessions.get(id) } });
    registry.register({ name: 'exec_command', inputSchema: { workspace_handle: z.string().uuid().optional(), cmd: z.string() }, handler: async args => {
      const sessionId = sessions.size + 1;
      const workspace = manager.resolve(args.workspace_handle);
      sessions.set(sessionId, { ...workspace, thread_id: currentThreadId() });
      return { structuredContent: { ...workspace, session_id: sessionId, output: args.cmd }, content: [{ type: 'text', text: args.cmd }] };
    } });
    registry.register({ name: 'write_stdin', inputSchema: { workspace_handle: z.string().uuid(), session_id: z.number() }, handler: async args => ({ structuredContent: manager.resolve(args.workspace_handle), content: [] }) });
    const exec = args => registry.get('exec_command').handler(args);
    const poll = args => registry.get('write_stdin').handler(args);
    const a = await exec({ workspace_handle: first.workspace_handle, cmd: 'first' });
    const thread = a.structuredContent.thread_id;
    const b = await exec({ thread_id: thread, workspace_handle: second.workspace_handle, cmd: 'second' });
    assert.equal(b.structuredContent.environment_id, 'b');
    assert.equal(b.structuredContent.thread_id, thread);
    assert.equal((await exec({ thread_id: thread, cmd: 'default' })).structuredContent.workspace_id, 'first');
    assert.equal((await poll({ thread_id: thread, session_id: b.structuredContent.session_id })).structuredContent.workspace_id, 'second');
    const other = await exec({ cmd: 'scratch' });
    const scratch = other.structuredContent.thread_id;
    assert.notEqual(scratch, thread);
    assert.equal(other.structuredContent.workspace_handle, undefined);
    assert.equal((await poll({ thread_id: scratch, session_id: b.structuredContent.session_id })).isError, true);
    assert.equal((await exec({ thread_id: scratch, workspace_handle: second.workspace_handle, cmd: 'override' })).structuredContent.workspace_id, 'second');
    assert.equal((await exec({ thread_id: scratch, cmd: 'back' })).structuredContent.workspace_root, other.structuredContent.workspace_root);
    assert.equal((await exec({ workspace_handle: scratch, cmd: 'invalid handle' })).isError, true);
    assert.equal((await exec({ thread_id: randomUUID(), cmd: 'unknown thread' })).isError, true);
    const manual = store.create();
    await Promise.all([manager.resolveThread(manual), manager.resolveThread(manual)]);
    assert.equal(created, 2);
    const saved = store.read(thread, { limit: 100 });
    assert.equal(saved.total, 8);
    assert.equal(saved.events[0].arguments.cmd, 'first');
    assert.equal(saved.events[3].result.structuredContent.output, 'second');
    assert.equal(saved.events[3].route.environment_id, 'b');
    assert.equal(saved.events[0].call_id, saved.events[1].call_id);
    assert.equal(store.read(thread, { limit: 1 }).next_cursor, '1');
    const savedHandles = JSON.parse(await fs.readFile(path.join(root, 'handles.json'), 'utf8'));
    assert.equal(savedHandles.handles.length, 2);
    const reloaded = makeManager();
    assert.equal((await reloaded.resolveThread(thread)).workspace_id, 'first');
    assert.equal((await reloaded.resolveThread(scratch)).workspace_root, other.structuredContent.workspace_root);
    assert.equal(reloaded.threadStore.read(thread, { limit: 100 }).total, 8);
    assert.match(reloaded.threadStore.export(thread, 'json').controller_path, /export\.json$/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('App calls join original thread and redact verification input and approval secrets', async () => {
  const store = new ThreadStore();
  const manager = { threadStore: store };
  const registry = new ToolRegistry({ threadStore: store, workspaceHandleManager: manager });
  const request = randomUUID();
  registry.register({ name: 'request_card', inputSchema: {}, handler: async () => ({ content: [{ type: 'text', text: 'card' }], structuredContent: { request_id: request }, _meta: { approval_nonce: 'secret-nonce' } }) });
  registry.register({ name: 'submit_verification_input', inputSchema: { request_id: z.string(), value: z.string() }, mcpMeta: { ui: { visibility: ['app'] } }, handler: async () => ({ content: [{ type: 'text', text: 'delivered' }] }) });
  const card = await registry.get('request_card').handler({});
  const id = card.structuredContent.thread_id;
  const submitted = await registry.get('submit_verification_input').handler({ request_id: request, value: 'secret-verification-code' });
  assert.equal(submitted.structuredContent.thread_id, id);
  assert.equal(store.threads.size, 1);
  const log = JSON.stringify(store.read(id));
  assert.doesNotMatch(log, /secret-nonce|secret-verification-code/);
  assert.match(log, /\[redacted\]/);
});
