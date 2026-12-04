import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../ccm-sidecar/config.mjs';

// The supervisor runs this before either Controller or OAuth sidecar starts,
// so the live OAuth store cannot race migration. New files inherit the
// deployment's protected destination-directory ACL.
export function migrateOAuthState(config, rootDir = config.rootDir) {
  const pairs = [
    ['ccm-oauth-state.json',config.stateFile],
    ['ccm-approval-secret.txt',config.approvalSecretFile],
    ['ccm-upstream-session.json',config.upstreamSessionFile],
  ].map(([name,dest])=>[path.join(rootDir,'.state',name),dest])
    .filter(([source,dest])=>path.resolve(source)!==path.resolve(dest));
  for(const [source,dest] of pairs) {
    if (!fs.existsSync(source) || fs.existsSync(dest)) continue;
    if (!fs.existsSync(path.dirname(dest))) throw Error('OAuth destination directory must be prepared before migration');
    fs.copyFileSync(source,dest,fs.constants.COPYFILE_EXCL);
  }
  // The destination must be complete before deleting any source.
  for(const [source,dest] of pairs) {
    if(fs.existsSync(source)&&!fs.existsSync(dest))throw Error('OAuth state migration incomplete');
  }
  for(const [source,dest] of pairs) {
    if(fs.existsSync(source)&&fs.existsSync(dest))fs.unlinkSync(source);
  }
}
export function migrateConfiguredOAuthState(rootDir=process.cwd()) {
  const config=loadConfig(rootDir);
  if(config.migrateLegacyState) migrateOAuthState(config,rootDir);
}
