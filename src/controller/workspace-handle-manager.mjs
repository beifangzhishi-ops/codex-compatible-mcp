import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ThreadStore, currentThreadId } from './thread-store.mjs';

function publicHandle(record) {
  return {
    workspace_handle: record.id,
    environment_id: record.environmentId,
    workspace_id: record.workspaceId,
    workspace_kind: record.kind,
    workspace_root: record.root,
    created_at: record.createdAt,
  };
}

export class WorkspaceHandleManager {
  constructor({ environmentRegistry, workerHub, stateFile = null, threadStore = null, now = () => new Date(), audit = null } = {}) {
    if (!environmentRegistry || !workerHub) {
      throw new Error(
        'WorkspaceHandleManager requires environmentRegistry and workerHub.',
      );
    }
    this.environmentRegistry = environmentRegistry;
    this.workerHub = workerHub;
    this.stateFile = stateFile || null;
    this.threadStore = threadStore || new ThreadStore({ stateDir: stateFile && path.join(path.dirname(stateFile), 'threads') });
    this.handles = new Map();
    this.#load();
    this.now = now;
    this.audit = audit;
    this.activityFile = this.stateFile && this.stateFile + '.activity.json';
    this.activity = new Map();
    try {
      if (this.activityFile && fs.existsSync(this.activityFile)) {
        const saved = new Map(JSON.parse(fs.readFileSync(this.activityFile, 'utf8')));
        for (const record of this.handles.values()) {
          if (record.kind !== 'registered') continue;
          const key = this.#activityKey(record.environmentId, record.workspaceId, record.root);
          const timestamp = saved.get(key);
          if (typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))) {
            this.activity.set(key, new Date(timestamp).toISOString());
          }
        }
      }
    } catch (error) {
      this.audit?.({ component: 'project-activity', event: 'load_failed', error: String(error) });
    }
  }

  #activityKey(environmentId, workspaceId, root) {
    return JSON.stringify([environmentId, workspaceId, root]);
  }

  #persistActivity() {
    if (!this.activityFile) return;
    const temporary = this.activityFile + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.activityFile), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify([...this.activity]) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, this.activityFile);
    } catch (error) {
      this.audit?.({ component: 'project-activity', event: 'save_failed', error: String(error) });
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch {}
    }
  }

  #touch(record) {
    if (record.kind !== 'registered') return;
    const key = this.#activityKey(record.environmentId, record.workspaceId, record.root);
    const timestamp = this.now().toISOString();
    if (this.activity.get(key) === timestamp) return;
    this.activity.set(key, timestamp);
    this.#persistActivity();
  }

  lastActiveAt(environmentId, workspaceId, root) {
    return this.activity.get(this.#activityKey(environmentId, workspaceId, root)) || null;
  }

  #load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    const text = fs.readFileSync(this.stateFile, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    for (const value of parsed?.handles || []) {
      if (!value?.id || !value?.environment_id || !value?.workspace_id ||
          value?.kind !== 'registered' || !value?.root) continue;
      this.handles.set(String(value.id), {
        id: String(value.id),
        environmentId: String(value.environment_id),
        workspaceId: String(value.workspace_id),
        kind: String(value.kind),
        root: String(value.root),
        createdAt: String(value.created_at || new Date().toISOString()),
      });
    }
  }

  #persist() {
    if (!this.stateFile) return;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const payload = {
      version: 2,
      handles: [...this.handles.values()].map((record) => ({
        id: record.id,
        environment_id: record.environmentId,
        workspace_id: record.workspaceId,
        kind: record.kind,
        root: record.root,
        created_at: record.createdAt,
      })),
    };
    fs.writeFileSync(
      this.stateFile,
      JSON.stringify(payload, null, 2) + '\n',
      'utf8',
    );
  }

  #create(environmentId, workspace) {
    const record = {
      id: crypto.randomUUID(),
      environmentId: String(environmentId),
      workspaceId: String(workspace.workspace_id),
      kind: String(workspace.kind),
      root: String(workspace.root),
      createdAt: new Date().toISOString(),
    };
    this.handles.set(record.id, record);
    this.#persist();
    this.#touch(record);
    return publicHandle(record);
  }

  async createProjectless(environmentId = null, threadId = currentThreadId() || this.threadStore.create()) {
    const environment = this.environmentRegistry.resolve(environmentId);
    const context = await this.threadStore.projectless(threadId, environment.id, () => this.workerHub.call(
      environment.id,
      'create_projectless_workspace',
      {},
      { timeoutMs: 10_000 },
    ));
    this.threadStore.bindDefault(threadId, context.workspace_handle);
    return context;
  }

  async resolveOrCreate(handleId, environmentId = null) {
    if (handleId) return this.resolve(handleId);
    return this.createProjectless(environmentId);
  }

  async resolveThread(threadId, handleId, environmentId) {
    const meta = this.threadStore.get(threadId);
    if (handleId) {
      if (environmentId) throw new Error('workspace_handle already determines the Worker');
      const context = this.resolveRegistered(handleId);
      this.threadStore.bindDefault(threadId, handleId);
      return context;
    }
    if (meta.default_handle && !environmentId) return this.resolve(meta.default_handle);
    if (meta.default_handle && environmentId) {
      const context = this.resolve(meta.default_handle);
      if (context.environment_id === environmentId) return context;
    }
    return this.createProjectless(environmentId, threadId);
  }

  resolveRegistered(handleId) {
    if (!this.handles.has(handleId)) throw new Error('Unknown or expired registered workspace_handle: ' + handleId);
    return this.resolve(handleId);
  }

  findRegistered(environmentId, workspace) {
    for (const record of this.handles.values()) {
      if (record.kind === 'registered' && record.environmentId === environmentId &&
          record.workspaceId === workspace.workspace_id && record.root === workspace.root) {
        this.#touch(record);
        return publicHandle(record);
      }
    }
    return null;
  }

  createRegistered(environmentId, workspace) {
    return this.#create(environmentId, workspace);
  }

  revokeRegistered(environmentId, workspaceId) {
    const removed = [];
    for (const [id, record] of this.handles) {
      if (record.kind === 'registered' &&
          record.environmentId === environmentId &&
          record.workspaceId === workspaceId) {
        removed.push([id, record]);
        this.handles.delete(id);
      }
    }
    try {
      this.#persist();
    } catch (error) {
      for (const [id, record] of removed) this.handles.set(id, record);
      throw error;
    }
    let changed = false;
    for (const key of this.activity.keys()) {
      const [worker, project] = JSON.parse(key);
      if (worker === environmentId && project === workspaceId) {
        this.activity.delete(key);
        changed = true;
      }
    }
    if (changed) this.#persistActivity();
    return removed.length;
  }

  resolve(handleId, { trackActivity = true } = {}) {
    const id = String(handleId || '');
    const record = this.handles.get(id);
    if (!record) {
      const context = this.threadStore.contexts.get(id);
      if (context) return context;
      throw new Error('Unknown or expired workspace_handle: ' + id);
    }
    if (trackActivity) this.#touch(record);
    return publicHandle(record);
  }

  close() {
    this.#persist();
  }
}
