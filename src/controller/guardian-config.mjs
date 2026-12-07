import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readCcmConfig, DEFAULT_CCM_CONFIG_FILE } from '../runtime/ccm-config.mjs';

const validEffort=v=>typeof v==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(v);
export const guardianEffortOptions=m=>[...new Set(['default',...(m.supported_reasoning_efforts??[m.reasoning_effort])])];
export const PROTOCOLS = ['responses','chat_completions'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const integer = (v,min,max, fallback) => {
  const n = Number(v ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) throw Error('Invalid numeric setting');
  return n;
};
function required(v) { if (typeof v !== 'string' || !v.trim()) throw Error('Missing required setting'); return v.trim(); }
export function validateGuardianConfig(value = {enabled:false,providers:[],models:[]}) {
  if (!Array.isArray(value.providers) || !Array.isArray(value.models)) throw Error('Invalid Guardian provider/model configuration');
  const providers = value.providers.map(p => {
    const url = new URL(required(p.base_url));
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('Invalid provider base URL');
    if (url.protocol === 'http:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw Error('Remote providers require HTTPS');
    if (!PROTOCOLS.includes(p.protocol)) throw Error('Invalid provider protocol');
    const keySource = p.api_key_config ? required(p.api_key_config) : null;
    if (keySource && !path.isAbsolute(keySource)) throw Error('CPA key file must be absolute');
    return { id:required(p.id), name:required(p.name), base_url:url.href.replace(/\/$/,''), protocol:p.protocol,
      enabled:p.enabled === true, api_key:typeof p.api_key === 'string' ? p.api_key : '', api_key_config:keySource,
      api_key_env:p.api_key_env === 'CCM_GUARDIAN_API_KEY' ? p.api_key_env : null };
  });
  if (new Set(providers.map(p=>p.id)).size !== providers.length) throw Error('Duplicate provider');
  const models = value.models.map(m => {
    if (!providers.some(p=>p.id===m.provider_id)) throw Error('Unknown provider');
    const effort = m.reasoning_effort || 'default';
    const supported=m.supported_reasoning_efforts??null;
    if (supported!==null && (!Array.isArray(supported)||supported.some(v=>!validEffort(v)))) throw Error('Invalid supported reasoning efforts');
    if (!validEffort(effort)||!guardianEffortOptions({reasoning_effort:effort,supported_reasoning_efforts:supported}).includes(effort)) throw Error('Invalid reasoning effort');
    return { id:required(m.id), provider_id:m.provider_id, model:required(m.model), enabled:m.enabled===true,
      reasoning_effort:effort, supported_reasoning_efforts:supported===null?null:[...new Set(supported)], timeout_ms:integer(m.timeout_ms,1000,180000,90000) };
  });
  if (new Set(models.map(m=>m.id)).size !== models.length) throw Error('Duplicate model entry');
  return { enabled:value.enabled===true, timeout_ms:integer(value.timeout_ms,1000,180000,90000), max_attempts:integer(value.max_attempts,1,3,2),
    max_turns:integer(value.max_turns,1,64,32), max_tool_calls:integer(value.max_tool_calls,1,128,64), providers, models };
}
export function modelEntries(config) {
  return config.models.map(m=>({ ...m, provider:config.providers.find(p=>p.id===m.provider_id) })).filter(m=>m.enabled && m.provider?.enabled);
}
export function modelFingerprint(entry) { return hash(entry); }
export function resolveProviderKey(provider) {
  if (provider.api_key) return provider.api_key;
  if (provider.api_key_env && process.env[provider.api_key_env]) return process.env[provider.api_key_env];
  if (!provider.api_key_config) return null;
  const lines=fs.readFileSync(provider.api_key_config,'utf8').split(/\r?\n/);
  const offset=lines.findIndex(line=>/^\s*api-keys:\s*$/.test(line));
  const match=offset>=0 && lines.slice(offset+1).find(line=>/^\s*-\s*\S+/.test(line));
  if (!match) throw Error('CPA client key is not available');
  return match.replace(/^\s*-\s*/,'').trim().replace(/^['"]|['"]$/g,'');
}
export class GuardianConfigStore {
  constructor(file=DEFAULT_CCM_CONFIG_FILE) { this.file=file; }
  read() { return validateGuardianConfig(readCcmConfig(this.file).controller.guardian); }
  view() {
    const c=this.read();
    return {...c, revision:hash(c), providers:c.providers.map(({api_key,api_key_config,api_key_env,...p})=>({...p,has_key:!!(api_key||api_key_config||api_key_env),key_source:api_key_config||api_key_env?'local':'manual'}))};
  }
  change(params) {
    const root=readCcmConfig(this.file), c=validateGuardianConfig(root.controller.guardian);
    if (params.get('revision')!==hash(c)) throw Error('Configuration changed; refresh page');
    const action=params.get('action'), id=params.get('id');
    const p=c.providers.find(x=>x.id===id), m=c.models.find(x=>x.id===id);
    const enabled=params.get('enabled')==='on';
    if (action==='guardian_toggle') {c.enabled=enabled;c.timeout_ms=Number(params.get('timeout_ms'));}
    else if (action==='guardian_provider_save') {
      if (!p) throw Error('Unknown provider');
      p.enabled=enabled;
    } else if(action==='guardian_model_save') {
      if(!m) throw Error('Unknown model');
      const target=params.has('model_target')?c.models.find(x=>x.id===params.get('model_target')):m;
      if(!target||target.provider_id!==(params.get('provider_id')??target.provider_id)) throw Error('Unknown registered provider/model');
      const effort=params.get('reasoning_effort')??m.reasoning_effort;
      if(!guardianEffortOptions(target).includes(effort)) throw Error('Unsupported reasoning effort');
      Object.assign(m,{provider_id:target.provider_id,model:target.model,supported_reasoning_efforts:target.supported_reasoning_efforts,reasoning_effort:effort});
      m.enabled=enabled;
      m.timeout_ms=Number(params.get('timeout_ms'));
    } else if(action==='guardian_model_move') {
      const i=c.models.indexOf(m), step=params.get('direction')==='up'?-1:1, j=params.has('position')?Number(params.get('position')):i+step;
      if(i<0 || !Number.isInteger(j) || j<0 || j>=c.models.length) throw Error('Invalid model position');
      c.models.splice(i,1); c.models.splice(j,0,m);
    } else throw Error('Unknown Guardian action');
    root.controller.guardian=validateGuardianConfig(c);
    const tmp=this.file+'.'+randomUUID()+'.tmp';
    try { fs.writeFileSync(tmp,JSON.stringify(root,null,2)+'\n',{mode:0o600,flag:'wx'}); fs.renameSync(tmp,this.file); }
    finally { fs.rmSync(tmp,{force:true}); }
  }
}

