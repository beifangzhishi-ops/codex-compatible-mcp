import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { listManagedProjects, manageProject } from './project-management.mjs';
import { FULL_ACCESS_DURATIONS } from './web-full-access.mjs';
import { GlobalRules, MAX_GLOBAL_RULES_LENGTH } from './global-rules.mjs';
import { simpleRules, editExecutionRules } from './execution-rules-editor.mjs';

const token = () => randomBytes(32).toString('base64url');
const escape = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const cookieName = 'ccm_project_session';
const ttl = 12 * 60 * 60_000;
const script = `
document.querySelectorAll('[data-guardian-model-form]').forEach(form=>{
  const provider=form.elements.provider_id, model=form.elements.model, effort=form.elements.reasoning_effort;
  const status=form.querySelector('[data-model-status]'), refresh=form.querySelector('[data-model-refresh]'), save=form.querySelector('button[type=submit], button:not([type])');
  const originalProvider=provider.value, originalModel=model.value, originalEffort=effort.value;
  const allEfforts=['default','none','minimal','low','medium','high','xhigh','max'];
  let catalog=[], sequence=0, loaded=false;
  function options(select, values, selected){
    select.replaceChildren(...values.map(([value,label])=>{const o=document.createElement('option');o.value=value;o.textContent=label;return o;}));
    if(values.some(([value])=>value===selected))select.value=selected;
  }
  function updateEffort(selected){
    const entry=catalog.find(m=>m.id===model.value), known=Array.isArray(entry?.efforts);
    const choices=known?['default',...entry.efforts]:allEfforts;
    const rows=choices.map(x=>[x,x]);
    if(selected&&!choices.includes(selected)&&provider.value===originalProvider&&model.value===originalModel&&selected===originalEffort) rows.push([selected,selected+' (当前配置)']);
    options(effort,rows,selected);
    effort.disabled=!model.value;
    status.textContent=model.value?(known?'已发现模型支持的思考强度':'Provider 未公布思考强度，选项未经接口确认'):'请选择模型';
    save.disabled=!model.value;
  }
  async function discover(keep){
    const serial=++sequence, id=provider.value, previous=keep?model.value:'', previousEffort=keep?effort.value:'default';
    const original=id===originalProvider?originalModel:'';
    catalog=[];model.disabled=effort.disabled=save.disabled=true;refresh.disabled=true;status.textContent='正在发现模型…';
    options(model,[['','请选择模型']], '');
    try {
      const body=new URLSearchParams({action:'guardian_discover',csrf:form.elements.csrf.value,revision:form.elements.revision.value,provider_id:id});
      const response=await fetch('/',{method:'POST',body});
      if(!response.ok)throw Error('discovery failed');
      const discovered=(await response.json()).models;
      if(serial!==sequence)return;
      catalog=discovered;
      const rows=[['','请选择模型'],...catalog.map(m=>[m.id,m.id])];
      if(original&&!catalog.some(m=>m.id===original))rows.push([original,original+' (当前配置，未发现)']);
      options(model,rows,previous);model.disabled=false;
      updateEffort(previousEffort);
      if(!catalog.length)status.textContent='Provider 未返回可选模型';
    }catch{
      if(serial!==sequence)return;
      options(model,[['','请选择模型'],...(original?[[original,original+' (当前配置)']]:[])],previous===original?original:'');
      model.disabled=false;updateEffort(previousEffort);status.textContent='模型发现失败，请刷新模型列表重试';
    }finally{if(serial===sequence)refresh.disabled=false;}
  }
  provider.addEventListener('change',()=>{loaded=true;discover(false);});
  model.addEventListener('change',()=>updateEffort('default'));
  refresh.addEventListener('click',()=>{loaded=true;discover(true);});
  const details=form.closest('details');
  details.addEventListener('toggle',()=>{if(details.open&&!loaded){loaded=true;discover(true);}});
  if(details.open){loaded=true;discover(true);}
});
let guardianDrag=null;
document.querySelectorAll('[data-guardian-position]').forEach(row=>{const handle=row.querySelector('[data-guardian-drag]');if(!handle)return;handle.addEventListener('dragstart',event=>{guardianDrag=row;event.dataTransfer.setData('text/plain',row.dataset.guardianPosition);});handle.addEventListener('dragend',()=>guardianDrag=null);row.addEventListener('dragover',event=>{if(guardianDrag)event.preventDefault();});row.addEventListener('drop',event=>{event.preventDefault();if(!guardianDrag||guardianDrag===row)return;const form=guardianDrag.querySelector('[data-guardian-order]');if(!form)return;form.elements.position.value=row.dataset.guardianPosition;form.requestSubmit();});});

const policySearch=document.querySelector('#execution-rule-search');
if(policySearch){
  const rows=[...document.querySelectorAll('.execution-rule')];
  const status=document.querySelector('#execution-rule-search-status');
  policySearch.addEventListener('input',()=>{
    const query=policySearch.value.trim().toLowerCase();
    let count=0;
    for(const row of rows){row.hidden=!row.dataset.search.toLowerCase().includes(query);if(!row.hidden)count++;}
    status.textContent=query?'匹配 '+count+' / '+rows.length+' 条规则':'';
  });
}
document.querySelectorAll('[data-policy-delete]').forEach(f=>f.onsubmit=()=>confirm('确认删除该命令规则？'));
const projectSearch=document.querySelector('#project-search');
if(projectSearch){
  const projects=[...document.querySelectorAll('.project')];
  const status=document.querySelector('#project-search-status');
  const filter=()=>{
    const query=projectSearch.value.trim().toLowerCase();
    let count=0;
    for(const project of projects){
      const name=project.querySelector('.project-info strong').textContent.toLowerCase();
      const path=project.querySelector('.project-path').textContent.toLowerCase();
      project.hidden=!!query&&!name.includes(query)&&!path.includes(query);
      if(!project.hidden)count++;
    }
    status.textContent=query?(count?'匹配 '+count+' / '+projects.length+' 个项目':'未找到匹配的项目'):'';
  };
  projectSearch.addEventListener('input',filter);
  filter();
}
document.querySelectorAll('[data-copy]').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent='已复制'}catch{b.textContent='请手动复制'}});
document.querySelectorAll('[data-remove]').forEach(f=>f.onsubmit=()=>confirm('确认注销该项目？文件不会删除，旧工作区句柄将失效。'));
document.querySelectorAll('[data-oauth-confirm]').forEach(f=>f.onsubmit=()=>confirm(f.dataset.oauthConfirm));
document.querySelectorAll('[data-oauth-copy]').forEach(f=>f.onsubmit=async event=>{
  event.preventDefault();
  const output=document.querySelector('#oauth-copy-result');
  const pending=fetch('/',{method:'POST',body:new URLSearchParams(new FormData(f))}).then(async r=>{if(!r.ok)throw Error('OAuth unavailable');return (await r.json()).secret;});
  let clipboard;
  try{if(typeof ClipboardItem==='function'&&navigator.clipboard?.write){const blob=pending.then(secret=>new Blob([secret],{type:'text/plain'}));blob.catch(()=>{});clipboard=navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]).then(()=>true,()=>false);}}catch{}
  try{const secret=await pending;let copied=clipboard&&await clipboard;if(!copied)try{await navigator.clipboard.writeText(secret);copied=true;}catch{}
    output.textContent=copied?'已复制授权密钥':secret;setTimeout(()=>{output.textContent='';},15000);
  }catch{output.textContent='复制失败，请重试';}
});
const forms=[...document.querySelectorAll('[data-handle]')];
let active=document.querySelector('.handle-result:not([hidden])'), timer;
function dismiss(){clearTimeout(timer);if(active){active.hidden=true;active.querySelector('code').textContent='';active=null;}}
function show(panel,message,text='',copied=false){
  dismiss();active=panel;panel.hidden=false;
  panel.querySelector('[data-status]').textContent=message;
  const code=panel.querySelector('code');code.textContent=text;code.hidden=!text;
  panel.querySelector('[data-recopy]').hidden=!text;
  if(copied)timer=setTimeout(dismiss,12000);
}
async function copyText(text){try{await navigator.clipboard.writeText(text);return true;}catch{return false;}}
document.querySelectorAll('.handle-result').forEach(panel=>{
  panel.querySelector('[data-dismiss]').onclick=()=>dismiss();
  panel.querySelector('[data-recopy]').onclick=async()=>{
    const text=panel.querySelector('code').textContent;
    const copied=await copyText(text);
    if(active===panel)show(panel,copied?'已复制到剪贴板':'自动复制失败，请手动复制下方文本',text,copied);
  };
});
forms.forEach(form=>form.onsubmit=async event=>{
  event.preventDefault();dismiss();
  const button=form.querySelector('button'),panel=form.closest('.project').querySelector('.handle-result');
  forms.forEach(f=>f.querySelector('button').disabled=true);button.textContent='复制中…';
  try{
    const pending=fetch('/',{method:'POST',body:new URLSearchParams(new FormData(form))}).then(async response=>{
      if(!response.ok)throw Error('获取工作区句柄失败，请刷新页面后重试。');
      const result=await response.json();if(result.error)throw Error(result.error);return result.handleText;
    });
    // Start the clipboard operation during the click gesture, including on WebKit.
    let clipboard;
    try{if(typeof ClipboardItem==='function'&&navigator.clipboard?.write){const blob=pending.then(text=>new Blob([text],{type:'text/plain'}));blob.catch(()=>{});clipboard=navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]).then(()=>true,()=>false);}}catch{}
    const text=await pending;
    const copied=(clipboard&&await clipboard)||await copyText(text);
    show(panel,copied?'已复制到剪贴板':'自动复制失败，请手动复制下方文本',text,copied);
  }catch(error){show(panel,error.message||'获取工作区句柄失败');}
  finally{forms.forEach(f=>f.querySelector('button').disabled=false);button.textContent='复制工作区句柄';}
});`;
const scriptHash = createHash('sha256').update(script).digest('base64');
const style = 'body{font:16px system-ui,sans-serif;background:#f5f6f8;color:#18212e;margin:0}main{max-width:760px;margin:auto;padding:20px 16px 48px}header{display:flex;justify-content:space-between;align-items:center;gap:12px}h1{font-size:26px;margin:12px 0}h2{font-size:19px;margin:0 0 14px}p{line-height:1.5;margin:8px 0}section,article{background:white;border:1px solid #dce1e8;border-radius:12px;padding:16px;margin:14px 0}article{padding:12px;background:#fafbfc}small,.muted{color:#536274;overflow-wrap:anywhere}label{display:block;margin:10px 0}input,select,button{font:inherit;border-radius:8px;border:1px solid #bac4d1;padding:10px;box-sizing:border-box}input,select{width:100%;background:white}button{background:#253f67;color:white;cursor:pointer;border:0}button.secondary{background:#e6eaf0;color:#18212e}button.danger{background:#fce9e7;color:#8d2424}.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.actions form{margin:0}.notice{background:#e8f4eb;border-color:#a7cfb0}.error{background:#fff0ef;border-color:#e4ada7}code{display:block;overflow-wrap:anywhere;user-select:all;padding:10px;background:#f0f2f5;border-radius:6px}a{color:#274d87}';
const projectStyle = '.project{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:8px 10px;margin:8px 0}.project-info{flex:1;min-width:0}.project-info strong{display:block;overflow-wrap:anywhere}.project-path{display:block;white-space:nowrap;overflow-x:auto;overflow-y:hidden;overflow-wrap:normal;margin:3px 0 0;font-size:14px;line-height:1.4}.project .actions{flex:none;flex-wrap:nowrap;gap:6px;margin:0}.project .actions button{white-space:nowrap;padding:8px;font-size:14px}.handle-result{flex:0 0 100%;min-width:0;font-size:14px}.handle-result code{white-space:pre-wrap;margin:6px 0}.handle-result [hidden]{display:none}.handle-result button{padding:5px 8px;font-size:14px}button:disabled{opacity:.6;cursor:wait}';
const searchStyle = '.project[hidden]{display:none}.project-search{margin:14px 0}.project-search input{margin-top:6px}.project-search-status:not(:empty){display:block;margin-top:6px}';
const policyStyle = '.execution-rule[hidden]{display:none}.execution-rule{padding:8px 10px;margin:8px 0}.execution-rule summary{cursor:pointer;display:flex;align-items:center;gap:8px}.execution-rule summary::before{content:"▸";color:#536274}.execution-rule[open] summary::before{content:"▾"}.execution-command{flex:1;min-width:0;white-space:nowrap;overflow-x:auto;font:14px monospace}.execution-decision{white-space:nowrap;font-size:13px}.execution-policy textarea{width:100%;box-sizing:border-box;font:14px monospace;padding:8px;border:1px solid #bac4d1;border-radius:8px;resize:vertical}.execution-policy details{margin-top:10px}.execution-policy summary{cursor:pointer}.execution-policy form button{margin-top:4px}';
const guardianStyle='.guardian input[type=checkbox]{width:auto}.guardian-health-healthy{color:#19763a}.guardian-health-error{color:#a22424}.guardian-health-checking{color:#926312}.guardian-health-unknown,.guardian-health-disabled{color:#536274}.guardian [data-guardian-drag]{cursor:grab}.guardian details{margin:8px 0}.guardian article{padding:10px}.guardian .actions button{padding:6px 10px}';
const html = (body) => '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CCM 管理</title><style>'+style+projectStyle+searchStyle+policyStyle+guardianStyle+'</style><main>'+body+'</main><script>'+script+'</script></html>';
function send(res, status, body, headers = {}) {
  res.writeHead(status, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'same-origin','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-"+scriptHash+"'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",...headers});
  res.end(html(body));
}
function redirect(res, headers = {}) { res.writeHead(303, {Location:'/', 'Cache-Control':'no-store',...headers}); res.end(); }
function json(res, value) { res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}); res.end(JSON.stringify(value)); }
function handleText(result) { return `CCM 项目：${result.workspace_id}（${result.environment_id}）\nworkspace_handle: ${result.workspace_handle}`; }
function handleResult(text='') { return '<div class="handle-result"'+(text?'':' hidden')+'><div role="status" data-status>'+(text?'项目已注册，可复制工作区句柄':'')+'</div><code'+(text?'':' hidden')+'>'+escape(text)+'</code><div class="actions"><button type="button" class="secondary" data-recopy'+(text?'':' hidden')+'>复制</button><button type="button" class="secondary" data-dismiss>关闭</button></div></div>'; }
function hidden(name,value) { return '<input type="hidden" name="'+escape(name)+'" value="'+escape(value)+'">'; }
function form(action, csrf, fields, label, extra='', buttonClass='') {
  return '<form method="post" action="/" '+extra+'>'+hidden('csrf',csrf)+hidden('action',action)+fields+'<button class="'+buttonClass+'">'+label+'</button></form>';
}
function fullAccessSection(grants, csrf) {
  const labels = ['1 分钟','5 分钟','30 分钟','1 小时','6 小时','1 天','7 天'];
  const options = FULL_ACCESS_DURATIONS.map((seconds,i) => '<option value="'+seconds+'"'+(seconds===21600?' selected':'')+'>'+labels[i]+'</option>').join('');
  let body = '<section><h2>全权限</h2><p class="muted">适用所有 Worker，不包含 Windows 管理员权限。</p>'+
    form('grant_issue',csrf,'<label>授权时长<select name="duration_seconds">'+options+'</select></label>','签发全权限');
  for (const grant of grants) {
    const id = grant.full_access_grant_id;
    const expiry = new Date(grant.expires_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
    body += '<article><p class="muted">有效期至 '+escape(expiry)+' (UTC+8)</p><code>'+escape(id)+'</code><div class="actions"><button type="button" data-copy="'+escape('full_access_grant_id: '+id)+'">复制全权限句柄</button>'+
      form('grant_revoke',csrf,hidden('grant_id',id),'撤销','','danger')+'</div></article>';
  }
  if (!grants.length) body += '<p class="muted">暂无有效授权</p>';
  return body+'</section>';
}
function globalRulesSection(rules, csrf) {
  return '<section><h2>全局规则</h2><p class="muted">保存后，下次调用 get_global_rules 即读取最新规则，无需重启 CCM 或刷新工具。</p>'+
    form('rules_save',csrf,hidden('revision',rules.revision)+'<label>模型全局规则<textarea name="rules" rows="10" maxlength="'+MAX_GLOBAL_RULES_LENGTH+'" style="width:100%;box-sizing:border-box;font:inherit;padding:10px;border:1px solid #bac4d1;border-radius:8px;resize:vertical">\n'+escape(rules.text)+'</textarea></label>','保存规则')+'</section>';
}
const decisionLabels = {allow:'放行 · Allow',prompt:'审批 · Prompt',forbidden:'禁止 · Forbidden'};
function policyFields(tokens, decision) {
  return '<label>命令参数（JSON 数组）<input name="tokens" required value="'+escape(JSON.stringify(tokens))+'" placeholder="[&quot;git&quot;,&quot;status&quot;]"></label>'+
    '<label>决策<select name="decision">'+Object.entries(decisionLabels).map(([key,label])=>'<option value="'+key+'"'+(key===decision?' selected':'')+'>'+label+'</option>').join('')+'</select></label>';
}
function executionRulesSection(policy, csrf) {
  if (!policy) return '';
  const simple = simpleRules(policy.text);
  const revision = hidden('revision',policy.revision);
  let body='<section class="execution-policy"><h2>执行权限规则</h2><p class="muted">所有 Worker 和工作区即时生效。未匹配规则时正常沙箱执行。</p>';
  if (simple) {
    body+='<label>搜索命令规则<input id="execution-rule-search" type="search" autocomplete="off" placeholder="命令、参数或决策"></label><small id="execution-rule-search-status" role="status"></small><p class="muted">'+simple.rows.length+' 条规则</p>';
    for (const row of simple.rows) {
      const command=row.tokens.map(t=>/\s/.test(t)?JSON.stringify(t):t).join(' ');
      const fields=revision+hidden('index',row.index);
      body+='<details class="execution-rule" data-search="'+escape(command+' '+decisionLabels[row.decision])+'"><summary><span class="execution-command" title="'+escape(command)+'">'+escape(command)+'</span><span class="execution-decision">'+decisionLabels[row.decision]+'</span></summary>'+
        form('execution_rule_edit',csrf,fields+policyFields(row.tokens,row.decision),'保存修改')+
        form('execution_rule_delete',csrf,fields,'删除规则','data-policy-delete','danger')+'</details>';
    }
    body+='<details><summary>＋ 添加规则</summary>'+form('execution_rule_add',csrf,revision+policyFields([], 'prompt'),'添加规则')+'</details>';
  } else body+='<p class="muted">当前文件包含高级规则，请使用原始编辑器。</p>';
  body+='<details'+(simple?'':' open')+'><summary>编辑原始 .rules 文件</summary>'+form('execution_rules_save',csrf,revision+'<label>原始规则<textarea name="policy" rows="12">\n'+escape(policy.text)+'</textarea></label>','保存执行权限规则')+'</details>';
  return body+'</section>';
}
function oauthSection(data,csrf) {
  if (!data) return '';
  if (data.error) return '<section><h2>OAuth</h2><p>OAuth 服务暂不可用</p></section>';
  let body='<section><h2>OAuth 授权</h2><div class="actions">'+
    form('oauth_copy',csrf,'','复制授权密钥','data-oauth-copy')+
    form('oauth_rotate',csrf,'','一键轮换密钥','data-oauth-confirm="轮换密钥？现有授权仍然有效。"')+
    form('oauth_revoke_all',csrf,'','撤销全部授权','data-oauth-confirm="所有客户端均需重新授权，确认？"','danger')+
    '</div><code id="oauth-copy-result" aria-live="polite"></code>';
  for(const a of data.authorizations || []) {
    body+='<article><strong>'+escape(a.clientName)+'</strong><p class="muted">'+escape(a.resource)+' · 最近刷新 '+escape(new Date(a.refreshedAt).toLocaleString('zh-CN'))+' · 有效期至 '+escape(new Date(a.expiresAt).toLocaleString('zh-CN'))+'</p>'+
      form('oauth_revoke',csrf,hidden('id',a.id),'撤销授权','data-oauth-confirm="确认撤销此授权？"','danger')+'</article>';
  }
  if(data.events?.length) {
    body+='<details><summary>最近安全事件</summary>';
    for(const e of data.events) body+='<p class="muted">'+escape(e.time)+' · '+escape(e.event)+' '+escape(e.ip || '')+' '+escape(e.outcome || '')+'</p>';
    body+='</details>';
  }
  return body+'</section>';
}
function guardianSection(data,csrf) {
  if(!data)return '';
  const fields=id=>hidden('revision',data.revision)+hidden('id',id||'');
  const check=(name,on,label)=>'<label><input type="checkbox" name="'+name+'"'+(on?' checked':'')+'> '+label+'</label>';
  const input=(name,value,label,type='text')=>'<label>'+label+'<input name="'+name+'" type="'+type+'" value="'+escape(value??'')+'"></label>';
  const select=(name,options,value,label)=>'<label>'+label+'<select name="'+name+'">'+options.map(([k,v])=>'<option value="'+escape(k)+'"'+(k===value?' selected':'')+'>'+escape(v)+'</option>').join('')+'</select></label>';
  const statuses={healthy:'\u6b63\u5e38',error:'\u5f02\u5e38',unknown:'\u672a\u68c0\u6d4b',checking:'\u68c0\u6d4b\u4e2d',disabled:'\u5df2\u505c\u7528'};
  const providerFields=p=>fields(p.id)+input('name',p.name,'Provider')+input('base_url',p.base_url,'Base URL')+select('protocol',[['responses','Responses API'],['chat_completions','Chat Completions API']],p.protocol,'API')+input('api_key','','API Key ('+(p.has_key?'configured; blank keeps existing':'not configured')+')','password')+check('clear_key',false,'\u6e05\u9664 Key')+check('enabled',p.enabled,'\u542f\u7528');
  const modelFields=m=>fields(m.id)+select('provider_id',data.providers.map(p=>[p.id,p.name]),m.provider_id,'Provider')+select('model',[[m.model||'',m.model||'请选择模型']],m.model||'','Model ID')+select('reasoning_effort',[[m.reasoning_effort,m.reasoning_effort]],m.reasoning_effort,'\u601d\u8003\u7b49\u7ea7')+'<button type="button" class="secondary" data-model-refresh>刷新模型列表</button><small class="muted" data-model-status role="status"></small>'+input('timeout_ms',m.timeout_ms,'\u8d85\u65f6 (ms)','number')+check('enabled',m.enabled,'\u542f\u7528');
  let body='<section class="guardian"><h2>\u81ea\u52a8\u5ba1\u6279</h2>'+form('guardian_toggle',csrf,fields()+input('timeout_ms',data.timeout_ms,'Total timeout (ms)','number')+check('enabled',data.enabled,'\u542f\u7528\u81ea\u52a8\u5ba1\u6279'),'\u4fdd\u5b58')+
    '<p class="muted">\u6309\u4f18\u5148\u7ea7\u4ece\u4e0a\u5230\u4e0b\u8c03\u7528\uff1b\u62d2\u7edd\u4e0d\u5207\u6362\u6a21\u578b\u3002</p>'+form('guardian_test',csrf,fields(),'\u5168\u90e8\u68c0\u6d4b');
  for(const [i,m] of data.models.entries()){
    const h=m.health||{},p=data.providers.find(p=>p.id===m.provider_id);
    const controls=(i>0?form('guardian_model_move',csrf,fields(m.id)+hidden('direction','up'),'&#8593;'):'')+(i<data.models.length-1?form('guardian_model_move',csrf,fields(m.id)+hidden('direction','down'),'&#8595;'):'')+
      (h.status!=='disabled'?form('guardian_test',csrf,fields(m.id),'\u68c0\u6d4b'):'');
    body+='<article data-guardian-position="'+i+'"><strong draggable="true" data-guardian-drag>'+ (i+1)+'. '+escape(m.model)+'</strong> <span class="muted">'+escape(p?.name||'')+' / '+escape(m.reasoning_effort)+'</span><div>'+'<span class="guardian-health-'+escape(h.status||'unknown')+'">'+escape(statuses[h.status]||statuses.unknown)+'</span>'+(h.duration_ms!=null?' / '+h.duration_ms+' ms':'')+(h.last_error?' / '+escape(h.last_error):'')+'</div>'+
      (h.last_success?'<small>\u6700\u8fd1\u6210\u529f: '+escape(new Date(h.last_success).toLocaleString('zh-CN'))+'</small>':'')+'<div class="actions">'+controls+'</div><form method="post" action="/" data-guardian-order hidden>'+hidden('csrf',csrf)+hidden('action','guardian_model_move')+fields(m.id)+hidden('position','')+'</form><details><summary>\u7f16\u8f91</summary>'+form('guardian_model_save',csrf,modelFields(m),'\u4fdd\u5b58','data-guardian-model-form')+form('guardian_model_delete',csrf,fields(m.id),'\u5220\u9664','','danger')+'</details></article>';
  }
  if(data.providers.length)body+='<details><summary>+ \u6dfb\u52a0\u6a21\u578b</summary>'+form('guardian_model_save',csrf,modelFields({enabled:true,reasoning_effort:'default',timeout_ms:90000}),'\u6dfb\u52a0','data-guardian-model-form')+'</details>';
  body+='<h3>Providers</h3>';
  for(const p of data.providers)body+='<details><summary>'+escape(p.name)+' / '+escape(p.protocol)+(p.enabled?'':' / \u5df2\u505c\u7528')+'</summary>'+form('guardian_provider_save',csrf,providerFields(p),'\u4fdd\u5b58')+form('guardian_provider_delete',csrf,fields(p.id),'\u5220\u9664','','danger')+'</details>';
  return body+'<details><summary>+ \u6dfb\u52a0 Provider</summary>'+form('guardian_provider_save',csrf,providerFields({enabled:true,protocol:'responses'}),'\u6dfb\u52a0')+'</details></section>';
}

function dashboard(data, session, grants, rules, oauth, policy, guardian) {
  const flash = session.flash;
  session.flash = null;
  const registered = session.registered;
  session.registered = null;
  let body = '<header><h1>CCM 管理</h1>'+'</header><p class="muted">注册项目、复制工作区句柄、注销项目。注销仅撤销注册和工作区句柄，不删除文件。</p>';
  if(flash) {
    body += '<section class="'+(flash.error?'error':'notice')+'"><p>'+escape(flash.error || flash.message)+'</p>';
    body += '</section>';
  }
  body += fullAccessSection(grants, session.csrf);
  body += executionRulesSection(policy, session.csrf);
  body += guardianSection(guardian,session.csrf);
  body += oauthSection(oauth,session.csrf);
  body += globalRulesSection(rules, session.csrf);
  body += '<div class="project-search"><label>搜索项目<input id="project-search" type="search" placeholder="输入项目名或路径" autocomplete="off"></label><small class="muted">各电脑内按最近活跃排序，刷新后更新顺序。</small><small id="project-search-status" class="project-search-status" role="status"></small></div>';
  for (const env of data.environments) {
    body += '<section><h2>'+escape(env.name || env.id)+'</h2><p class="muted">'+escape(env.id)+' · '+escape(env.state)+'</p>';
    if(env.state !== 'normal') { body += '<p>'+escape(env.abnormal_reason || env.project_discovery_error || '机器不可用')+'</p></section>'; continue; }
    for (const p of env.projects || []) {
      const fields=hidden('environment_id',env.id)+hidden('workspace_id',p.project_id);
      const text=registered?.environment_id===env.id&&registered.workspace_id===p.project_id?handleText(registered):'';
      body += '<article class="project"><div class="project-info"><strong>'+escape(p.project_id)+'</strong><div class="muted project-path" tabindex="0">'+escape(p.root)+'</div></div><div class="actions">'+form('handle',session.csrf,fields,'复制工作区句柄','data-handle')+form('remove',session.csrf,fields,'注销','data-remove','danger')+'</div>'+handleResult(text)+'</article>';
    }
    const hints = env.project_directory_hints || [];
    if(hints.length) body += '<p class="muted">常用目录：'+hints.map(escape).join(' · ')+'</p>';
    body += '<form method="post" action="/">'+hidden('csrf',session.csrf)+hidden('environment_id',env.id)+
      '<label>项目绝对路径<input name="path" placeholder="输入完整目录路径" required></label><div class="actions"><button name="action" value="register">注册项目</button></div><small>目录不存在时自动创建。</small></form></section>';
  }
  return body + '<p><a href="/">刷新列表</a></p>';
}
async function readForm(req) {
  if (String(req.headers['content-type']||'').split(';')[0] !== 'application/x-www-form-urlencoded') throw Error('Unsupported request content type.');
  let data = '';
  for await (const chunk of req) { data += chunk; if (data.length > 65536) throw Error('Request too large.'); }
  return new URLSearchParams(data);
}
export function createProjectManagementServer(runtime, { publicOrigin, port=4193, list=listManagedProjects, manage=manageProject, oauthOwner=null } = {}) {
  const globalRules = runtime.globalRules || new GlobalRules();
  const origins = new Set(['http://127.0.0.1:'+port, 'http://localhost:'+port, ...(publicOrigin ? [publicOrigin] : [])]);
  const hosts = new Set([...origins].map(origin=>new URL(origin).host));
  const sessions = new Map();
  let actions = Promise.resolve();
  const sessionCookie = (value, secure, age) => cookieName+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(secure?'; Secure':'');
  const server = http.createServer(async (req,res) => {
    try {
      if (!hosts.has(req.headers.host) || new URL(req.url, 'http://127.0.0.1').pathname !== '/') { send(res,404,'Not found.'); return; }
      if (!['GET','POST'].includes(req.method)) { send(res,405,'Method not allowed.'); return; }
      const origin = req.headers.origin;
      if (req.method === 'POST' && (!origins.has(origin) || new URL(origin).host !== req.headers.host && !(origin===publicOrigin && req.headers['x-forwarded-proto']==='https'))) { send(res,403,'Forbidden.'); return; }
      const secure = origin===publicOrigin || req.headers['x-forwarded-proto']==='https' || (publicOrigin && req.headers.host===new URL(publicOrigin).host);
      const sid = String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1);
      for (const [id,s] of sessions) if (s.expires <= Date.now()) sessions.delete(id);
      let session = sessions.get(sid);
      if(req.method==='GET') {
        let headers = {};
        if(!session) {
          const id=token();
          session={csrf:token(),expires:Date.now()+ttl};
          sessions.set(id,session);
          headers={'Set-Cookie':sessionCookie(id,secure,ttl/1000)};
        }
        send(res,200,dashboard(await list(runtime),session,runtime.webFullAccess.list(),globalRules.read(),oauthOwner ? await oauthOwner('list').catch(()=>({error:true})) : null,runtime.codexPolicy?.readRules(),runtime.guardianReviewer?.view?.()),headers); return;
      }
      const params=await readForm(req);
      const action=params.get('action');
      if(!session || params.get('csrf')!==session.csrf) { send(res,403,'请刷新页面后重试。'); return; }
      if (oauthOwner && ['oauth_copy','oauth_rotate','oauth_revoke','oauth_revoke_all'].includes(action)) {
        try {
          const result=await oauthOwner(action.slice(6),params.get('id'));
          if(action==='oauth_copy'){json(res,result);return;}
          session.flash={message:'OAuth 操作已完成'};
        } catch {session.flash={error:'OAuth 操作失败'};}
        if(action==='oauth_copy'){send(res,503,'OAuth unavailable');return;}
        redirect(res);return;
      }
      if (runtime.guardianReviewer && action?.startsWith('guardian_')) {
        if(action==='guardian_discover') {
          try {json(res,await runtime.guardianReviewer.store.discover(params));}
          catch {send(res,502,'Provider model discovery failed');}
          return;
        }
        try {
          if(action==='guardian_test') {
            if(params.get('revision')!==runtime.guardianReviewer.store.view().revision)throw Error('Configuration changed; refresh page');
            await runtime.guardianReviewer.test(params.get('id'));
          } else runtime.guardianReviewer.store.change(params);
          session.flash={message:'Guardian configuration / test updated'};
        } catch(error) {session.flash={error:String(error?.message||error)};}
        redirect(res);return;
      }
      if (action === 'rules_save') {
        try {
          globalRules.save(params.get('rules'), params.get('revision'));
          session.flash = {message:'全局规则已保存，下次读取立即生效。'};
        } catch(error) { session.flash={error:String(error?.message||error)}; }
        redirect(res); return;
      }
      if (runtime.codexPolicy && ['execution_rules_save','execution_rule_add','execution_rule_edit','execution_rule_delete'].includes(action)) {
        try {
          editExecutionRules(runtime.codexPolicy,params);
          session.flash={message:'执行权限规则已保存，即时生效。'};
        } catch(error) {session.flash={error:String(error?.message||error)};}
        redirect(res); return;
      }
      if (action === 'grant_issue' || action === 'grant_revoke') {
        try {
          if (action === 'grant_issue') {
            runtime.webFullAccess.issue(Number(params.get('duration_seconds')));
            session.flash = {message:'全权限已签发，请复制工作区句柄给模型。'};
          } else {
            runtime.webFullAccess.revoke(params.get('grant_id'));
            session.flash = {message:'全权限已撤销。'};
          }
        } catch(error) { session.flash={error:String(error?.message||error)}; }
        redirect(res); return;
      }
      if(!['register','handle','remove'].includes(action)) {send(res,400,'Invalid action.');return;}
      const args={environment_id:params.get('environment_id')||'',workspace_id:params.get('workspace_id')||undefined,path:params.get('path')||undefined};
      if(!args.environment_id || (action==='register'?!args.path:!args.workspace_id)){send(res,400,'缺少项目参数。');return;}
      const perform=async()=>{
        try {
          const result=await manage(runtime,action,args);
          if(action==='handle'){json(res,{handleText:handleText(result)});return;}
          if(action==='register')session.registered=result;
          else session.flash={message:'项目已注销，文件已保留。'};
        } catch(error) {
          const message=String(error?.message||error);
          if(action==='handle'){json(res,{error:message});return;}
          session.flash={error:message};
        }
      };
      actions=actions.then(perform,perform);
      await actions;
      if(action!=='handle')redirect(res);
    } catch { if(!res.headersSent)send(res,500,'管理页请求失败。');else res.destroy(); }
  });
  return server;
}
