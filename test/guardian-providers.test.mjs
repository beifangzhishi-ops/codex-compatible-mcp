import test from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GuardianConfigStore, validateGuardianConfig } from '../src/controller/guardian-config.mjs';
import { GuardianReviewer } from '../src/controller/guardian-reviewer.mjs';
import { CpaReviewClient, ChatReviewClient } from '../src/controller/cpa-review-client.mjs';
import { GUARDIAN_OUTPUT_SCHEMA } from '../src/controller/guardian-assessment.mjs';
import { createProjectManagementServer } from '../src/controller/project-management-web.mjs';
import { GlobalRules } from '../src/controller/global-rules.mjs';
import { WebFullAccess } from '../src/controller/web-full-access.mjs';

const config=()=>validateGuardianConfig({enabled:true,timeout_ms:5000,max_attempts:2,providers:[
  {id:'a',name:'A',protocol:'responses',base_url:'http://127.0.0.1:8317/v1',enabled:true,api_key:'fixture-secret'},
  {id:'b',name:'B',protocol:'chat_completions',base_url:'https://example.invalid/v1',enabled:true,api_key:'fixture-secret-2'},
],models:[
  {id:'first',provider_id:'a',model:'one',enabled:true,reasoning_effort:'high',supported_reasoning_efforts:['low','high','xhigh'],timeout_ms:2000},
  {id:'second',provider_id:'b',model:'two',enabled:true,reasoning_effort:'max',supported_reasoning_efforts:['low','high','max'],timeout_ms:2000},
]});
function makeStore(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ccm-guardian-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'ccm.config.json');
  fs.writeFileSync(file,JSON.stringify({version:1,controller:{guardian:config(),other:'untouched'},worker:{},restart_allowlist:{},worker_quarantine_errors:{},codex:{}}));
  return new GuardianConfigStore(file);
}
const args={approval:{approval_id:'fixture',intent_sha256:'hash'},action:{cmd:'fixture'}};
const assessment=outcome=>({text:JSON.stringify({outcome}),rounds:1,toolCalls:0});
const unavailable=()=>Object.assign(Error('unavailable'),{httpStatus:503});
const registry={list:()=>[]};

test('config store keeps secrets private, updates priority atomically and rejects stale revision',t=>{
  const store=makeStore(t),initial=store.view();
  assert.doesNotMatch(JSON.stringify(initial),/fixture-secret/);
  assert.equal(initial.providers[0].has_key,true);
  const post=(fields,revision=store.view().revision)=>store.change(new URLSearchParams({revision,...fields}));
  post({action:'guardian_model_move',id:'second',direction:'up'});
  assert.equal(store.read().models[0].id,'second');
  assert.throws(()=>post({action:'guardian_model_delete',id:'first'},initial.revision),/changed/);
  post({action:'guardian_provider_save',id:'a',name:'Renamed',base_url:'http://localhost:8317/v1',protocol:'chat_completions',enabled:'on',api_key:'replacement'});
  assert.equal(store.read().providers[0].api_key,'fixture-secret');
  assert.equal(store.read().providers[0].name,'A');
  assert.equal(store.read().providers[0].base_url,'http://127.0.0.1:8317/v1');
  assert.equal(store.read().providers[0].protocol,'responses');
  assert.equal(JSON.parse(fs.readFileSync(store.file)).controller.other,'untouched');
  assert.throws(()=>post({action:'guardian_provider_delete',id:'a'}),/Unknown Guardian action/);
  post({action:'guardian_model_save',id:'first',provider_id:'a',model_target:'first',enabled:'on',reasoning_effort:'xhigh',timeout_ms:'3000'});
  assert.equal(store.read().models[1].reasoning_effort,'xhigh');
  assert.equal(store.read().models[1].model,'one');
  assert.equal(store.read().models[1].provider_id,'a');
  assert.equal(store.read().models[1].timeout_ms,3000);
  assert.throws(()=>post({action:'guardian_model_save',id:'first',provider_id:'b',model_target:'second',enabled:'on',reasoning_effort:'xhigh',timeout_ms:'3000'}),/Unsupported reasoning effort/);
  assert.throws(()=>post({action:'guardian_model_save',id:'first',provider_id:'a',model_target:'second',enabled:'on',reasoning_effort:'high',timeout_ms:'3000'}),/Unknown registered provider\/model/);
  assert.throws(()=>post({action:'guardian_model_save',id:'first',model_target:'unregistered',enabled:'on',reasoning_effort:'high',timeout_ms:'3000'}),/Unknown registered provider\/model/);
  post({action:'guardian_model_save',id:'first',provider_id:'b',model_target:'second',enabled:'on',reasoning_effort:'high',timeout_ms:'3000'});
  assert.equal(store.read().models[1].provider_id,'b');
  assert.equal(store.read().models[1].model,'two');
  assert.deepEqual(store.read().models[1].supported_reasoning_efforts,['low','high','max']);
  assert.throws(()=>post({action:'guardian_provider_save',enabled:'on'}),/Unknown provider/);
  assert.throws(()=>post({action:'guardian_model_save',enabled:'on',timeout_ms:'3000'}),/Unknown model/);
  assert.throws(()=>post({action:'guardian_model_delete',id:'first'}),/Unknown Guardian action/);
});
test('failover uses priority, health and recovery, not a second opinion on a deny',async()=>{
  const c=config(),calls=[];
  let primaryWorks=false;
  const reviewer=new GuardianReviewer({config:c,toolRegistry:registry,clientFactory:entry=>({
    async complete({invokeTool,tools}){
      calls.push(entry.id);
      if(entry.id==='first'&&!primaryWorks)throw unavailable();
      if(tools[0]?.name==='guardian_probe'){await invokeTool('guardian_probe',{});return assessment('allow');}
      return assessment(entry.id==='first'?'deny':'allow');
    }
  })});
  assert.equal((await reviewer.review(args)).outcome,'allow');
  assert.deepEqual(calls,['first','second']);
  assert.equal((await reviewer.review(args)).outcome,'allow');
  assert.deepEqual(calls,['first','second','second']);
  primaryWorks=true;
  await reviewer.test('first');
  assert.equal((await reviewer.review(args)).outcome,'deny');
  assert.deepEqual(calls,['first','second','second','first','first']);
});
test('no failover after reviewer tool invocation or cancellation; disabled models skipped',async()=>{
  const c=config(),calls=[];
  const reviewer=new GuardianReviewer({config:c,toolRegistry:registry,clientFactory:entry=>({
    async complete({invokeTool}){calls.push(entry.id);try{await invokeTool('fixture',{});}catch{}throw unavailable();}
  })});
  await assert.rejects(reviewer.review(args),e=>e.guardianReviewToolInvocations===1);
  assert.deepEqual(calls,['first']);
  const aborted=new AbortController();aborted.abort(Error('cancelled'));
  await assert.rejects(reviewer.review({...args,signal:aborted.signal}),/cancelled/);
  assert.deepEqual(calls,['first']);
  c.models[0].enabled=false;
  const disabled=new GuardianReviewer({config:c,toolRegistry:registry,clientFactory:entry=>({complete:async()=>{calls.push(entry.id);return assessment('allow');}})});
  assert.equal((await disabled.review(args)).outcome,'allow');
  assert.deepEqual(calls,['first','second']);
});
test('responses and chat send per-model effort and correlate tool results',async()=>{
  const requests=[];
  const tools=[{type:'function',name:'probe',description:'mock',parameters:{type:'object',properties:{}}}];
  const responseClient=new CpaReviewClient({apiKey:'fixture',reasoningEffort:'xhigh',fetchImpl:async(url,options)=>{
    requests.push({url,body:JSON.parse(options.body)});
    return {ok:true,json:async()=>({output:[{type:'message',content:[{type:'output_text',text:'{"outcome":"allow"}'}]}]})};
  }});
  await responseClient.complete({instructions:'test',prompt:'test',tools,schema:GUARDIAN_OUTPUT_SCHEMA,invokeTool:async()=>''});
  assert.deepEqual(requests[0].body.reasoning,{effort:'xhigh'});
  const chat=new ChatReviewClient({apiKey:'fixture',reasoningEffort:'max',fetchImpl:async(url,options)=>{
    requests.push({url,body:JSON.parse(options.body)});
    return {ok:true,json:async()=>({choices:[{finish_reason:requests.length===2?'tool_calls':'stop',message:requests.length===2?{role:'assistant',content:null,reasoning_content:'fixture',tool_calls:[{id:'c',type:'function',function:{name:'probe',arguments:'{}'}}]}:{role:'assistant',content:'{"outcome":"deny"}'}}]})};
  }});
  const result=await chat.complete({instructions:'test JSON',prompt:'test',tools,schema:GUARDIAN_OUTPUT_SCHEMA,invokeTool:async()=> 'fixture-result'});
  assert.equal(result.text,'{"outcome":"deny"}');
  assert.equal(requests[1].body.reasoning_effort,'max');
  assert.equal(requests[1].body.tools[0].function.name,'probe');
  assert.equal(requests[2].body.messages.at(-2).reasoning_content,'fixture');
  assert.equal(requests[2].body.messages.at(-1).tool_call_id,'c');
  assert.equal(requests[2].body.messages.at(-1).content,'fixture-result');
});
test('private management page exposes status and priority but not keys; mutation retains CSRF',async t=>{
  const store=makeStore(t),reviewer=new GuardianReviewer({store,config:()=>store.read(),toolRegistry:registry,clientFactory:()=>({complete:async({invokeTool})=>{await invokeTool('guardian_probe',{});return assessment('allow');}})});
  const server=createProjectManagementServer({guardianReviewer:reviewer,webFullAccess:new WebFullAccess(),globalRules:new GlobalRules()},{port:4193,list:async()=>({environments:[]})});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:4193',url='http://127.0.0.1:'+server.address().port;
  const host={Host:'127.0.0.1:4193'};
  const request=(method,headers,body)=>new Promise((resolve,reject)=>{const req=http.request(url,{method,headers},res=>{let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:{get:n=>Array.isArray(res.headers[n])?res.headers[n][0]:res.headers[n]},text:async()=>text}));});req.on('error',reject);req.end(body);});
  const page=await request('GET',host);
  const html=await page.text(),cookie=page.headers.get('set-cookie').split(';')[0],csrf=html.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal(page.status,200);
  assert.match(html,/data-guardian-position="0"/);
  assert.match(html,/A \/ high/);
  assert.match(html,/<select name="provider_id">/);
  assert.match(html,/<select name="model_target">/);
  assert.match(html,/<select name="reasoning_effort">/);
  assert.match(html,/data-efforts="\[&quot;default&quot;,&quot;low&quot;,&quot;high&quot;,&quot;xhigh&quot;\]"/);
  assert.doesNotMatch(html,/name="(?:api_key|base_url|protocol)"/);
  assert.doesNotMatch(html,/guardian_(?:model_delete|provider_delete|discover)/);
  assert.doesNotMatch(html,/fixture-secret/);
  const post=(fields,extra={})=>request('POST',{...host,Origin:origin,Cookie:cookie,'Content-Type':'application/x-www-form-urlencoded',...extra},new URLSearchParams({csrf,revision:store.view().revision,...fields}).toString());
  assert.equal((await post({action:'guardian_model_move',id:'second',direction:'up',csrf:'wrong'})).status,403);
  assert.equal((await post({action:'guardian_model_move',id:'second',direction:'up'})).status,303);
  assert.equal(store.read().models[0].id,'second');
  assert.equal((await post({action:'guardian_test',id:'second'})).status,303);
  assert.equal(reviewer.view().models[0].health.status,'healthy');
});

