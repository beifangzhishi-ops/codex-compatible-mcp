import fs from 'node:fs';
import { loadConfig } from '../../ccm-sidecar/config.mjs';

export function createOAuthOwner(rootDir) {
  const config = loadConfig(rootDir);
  const secret = () => fs.readFileSync(config.approvalSecretFile,'utf8').trim();
  return async (action, id) => {
    if (action === 'copy') return {secret:secret()};
    const result = await fetch('http://127.0.0.1:18211/oauth-owner',{
      method:'POST',headers:{authorization:'Bearer '+secret(),'content-type':'application/json'},
      body:JSON.stringify({action,id}),signal:AbortSignal.timeout(3000)
    });
    if (!result.ok) throw Error('OAuth owner service unavailable');
    return result.json();
  };
}
