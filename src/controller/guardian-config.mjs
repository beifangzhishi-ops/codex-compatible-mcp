import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readCcmConfig, DEFAULT_CCM_CONFIG_FILE } from '../runtime/ccm-config.mjs';

export const EFFORTS = ['default','none','minimal','low','medium','high','xhigh','max'];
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
    if (!EFFORTS.includes(effort)) throw Error('Invalid reasoning effort');
    return { id:required(m.id), provider_id:m.provider_id, model:required(m.model), enabled:m.enabled===true,
      reasoning_effort:effort, timeout_ms:integer(m.timeout_ms,1000,180000,90000) };
  });
  if (new Set(models.map(m=>m.id)).size !== models.length) throw Error('Duplicate model entry');
  return { enabled:value.enabled===true, timeout_ms:integer(value.timeout_ms,1000,180000,90000), max_attempts:integer(value.max_attempts,1,3,2),
    max_turns:integer(value.max_turns,1,64,8), max_tool_calls:integer(value.max_tool_calls,1,128,16), providers, models };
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
  async discover(params, fetchImpl=fetch) {
    const c=this.read();
    if(params.get('revision')!==hash(c)) throw Error('Configuration changed; refresh page');
    const p=c.providers.find(p=>p.id===params.get('provider_id'));
    if(!p) throw Error('Unknown provider');
    let data;
    try {
      const key=resolveProviderKey(p);
      const response=await fetchImpl(p.base_url+'/models',{headers:key?{Authorization:'Bearer '+key}:{},signal:AbortSignal.timeout(10000),redirect:'error'});
      if(!response.ok) throw Error('HTTP '+response.status);
      data=await response.json();
    } catch { throw Error('Provider model discovery failed'); }
    if(!Array.isArray(data?.data)) throw Error('Invalid provider model list');
    const models=new Map();
    for(const m of data.data) {
      if(typeof m?.id!=='string'||!m.id.trim()) continue;
      if(Array.isArray(m.output_modalities)&&!m.output_modalities.includes('text')) continue;
      const levels=m.effort?.supported_levels ?? m.supported_reasoning_efforts;
      const efforts=Array.isArray(levels)?[...new Set(levels.filter(x=>EFFORTS.includes(x)&&x!=='default'))]:null;
      models.set(m.id,{id:m.id,efforts});
    }
    return {models:[...models.values()].sort((a,b)=>a.id.localeCompare(b.id))};
  }
  change(params) {
    const root=readCcmConfig(this.file), c=validateGuardianConfig(root.controller.guardian);
    if (params.get('revision')!==hash(c)) throw Error('Configuration changed; refresh page');
    const action=params.get('action'), id=params.get('id');
    const p=c.providers.find(x=>x.id===id), m=c.models.find(x=>x.id===id);
    const enabled=params.get('enabled')==='on';
    if (action==='guardian_toggle') {c.enabled=enabled;c.timeout_ms=Number(params.get('timeout_ms'));}
    else if (action==='guardian_provider_save') {
      if (id && !p) throw Error('Unknown provider');
      const next={...p,id:p?.id||randomUUID(), name:params.get('name'),base_url:params.get('base_url'),protocol:params.get('protocol'),enabled};
      if (params.get('api_key')) { next.api_key=params.get('api_key'); next.api_key_config=null; next.api_key_env=null; }
      if (params.get('clear_key')==='on') { next.api_key='';next.api_key_config=null;next.api_key_env=null; }
      if(p) Object.assign(p,next); else c.providers.push(next);
    } else if(action==='guardian_provider_delete') {
      if(!p || c.models.some(x=>x.provider_id===id)) throw Error('Delete associated models first');
      c.providers=c.providers.filter(x=>x.id!==id);
    } else if(action==='guardian_model_save') {
      if(id && !m) throw Error('Unknown model');
      const next={id:m?.id||randomUUID(),provider_id:params.get('provider_id'),model:params.get('model'),enabled,reasoning_effort:params.get('reasoning_effort'),timeout_ms:Number(params.get('timeout_ms'))};
      if(m) Object.assign(m,next); else c.models.push(next);
    } else if(action==='guardian_model_delete') {
      if(!m) throw Error('Unknown model'); c.models=c.models.filter(x=>x.id!==id);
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

