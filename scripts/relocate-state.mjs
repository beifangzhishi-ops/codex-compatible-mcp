import fs from 'node:fs';
import path from 'node:path';
import { readCcmSection } from '../src/runtime/ccm-config.mjs';

// Explicit offline relocation. The supervisor invokes this before starting
// either state writer. Refuse collisions instead of merging authorization data.
const CONTROLLER_FILES = ['rules', 'threads', 'approval-receipts.json',
  'global-rules.txt', 'transfer-tasks.json', 'trusted-package-scripts.json'];
const OAUTH_FILES = ['ccm-oauth-state.json', 'ccm-approval-secret.txt',
  'ccm-upstream-session.json', 'ccm-upstream-session.json.cf'];

export function relocateState(source, root) {
  const state = path.join(root, '.state');
  const controller = path.join(state, 'controller');
  const oauth = path.join(state, 'oauth');
  for (const dir of [source, controller, oauth]) {
    if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink())
      throw Error('Relocation requires prepared real directories');
  }
  const pairs = [...CONTROLLER_FILES.map(name => [path.join(source,name),path.join(controller,name)]),
    ...OAUTH_FILES.map(name => [path.join(source,'oauth',name),path.join(oauth,name)])];
  const pending = [];
  for (const [from,to] of pairs) {
    const a = fs.existsSync(from), b = fs.existsSync(to);
    if (a && b) throw Error('State relocation destination already exists: ' + path.basename(to));
    if (a) {
      if (fs.lstatSync(from).isSymbolicLink()) throw Error('Unexpected state symlink');
      pending.push([from,to]);
    }
  }
  for (const name of ['ccm-oauth-state.json','ccm-approval-secret.txt']) {
    if (!fs.existsSync(path.join(source,'oauth',name)) && !fs.existsSync(path.join(oauth,name)))
      throw Error('Required OAuth state missing: ' + name);
  }
  const moved = [];
  try {
    for (const [from,to] of pending) { fs.renameSync(from,to); moved.push([from,to]); }
  } catch (error) {
    for (const [from,to] of moved.reverse()) fs.renameSync(to,from);
    throw error;
  }
}

export function relocateConfiguredState(root = process.cwd()) {
  const source = readCcmSection('controller',path.join(root,'ccm.config.json')).env.CCM_STATE_RELOCATION_SOURCE;
  if (source) {
    if (!path.isAbsolute(source)) throw Error('State relocation source must be absolute');
    relocateState(source,root);
  }
}
