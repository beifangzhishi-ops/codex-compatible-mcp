import { CpaReviewClient, ChatReviewClient, reviewErrorDetails } from './cpa-review-client.mjs';
import { GUARDIAN_OUTPUT_SCHEMA, parseGuardianAssessment } from './guardian-assessment.mjs';
import { guardianInstructions, guardianReviewPrompt } from './guardian-prompts.mjs';
import { GuardianToolDispatcher } from './guardian-tool-dispatcher.mjs';
import { GuardianConfigStore, modelEntries, modelFingerprint, resolveProviderKey } from './guardian-config.mjs';
import { mayRetryGuardian, waitForGuardianRetry } from './guardian-retry.mjs';

const RECOVERY_MS=60000;
const timeoutError=()=>Object.assign(Error('Guardian review timed out'),{name:'TimeoutError'});
const reason=error=>{const details=reviewErrorDetails(error);return details.error_category+(details.http_status?' (HTTP '+details.http_status+')':'');};
function deadline(ms,parent) {
  const c=new AbortController();
  const abort=()=>c.abort(parent.reason);
  if(parent?.aborted) abort(); else parent?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>c.abort(timeoutError()),ms);
  timer.unref?.();
  return {signal:c.signal,close:()=>{clearTimeout(timer);parent?.removeEventListener('abort',abort);}};
}
export class GuardianReviewer {
  constructor({ config=null, client=null, clientFactory=null, toolRegistry=null, audit=null, store=new GuardianConfigStore() }={}) {
    this.store=store;
    this.getConfig=typeof config==='function'?config:()=>config||store.read();
    this.client=client;
    this.clientFactory=clientFactory;
    this.toolRegistry=toolRegistry;
    this.audit=typeof audit==='function'?audit:null;
    this.health=new Map();
    this.probes=new Map();
    if(!config&&!client) {
      this.recovery=setInterval(()=>this.recover().catch(()=>{}),RECOVERY_MS);
      this.recovery.unref?.();
    }
  }
  close(){clearInterval(this.recovery);}
  attachToolRegistry(registry){this.toolRegistry=registry;}
  isEnabled(){return this.getConfig()?.enabled===true;}
  createClient(entry,config) {
    if(this.client) return this.client;
    if(this.clientFactory) return this.clientFactory(entry,config);
    const Client=entry.provider.protocol==='chat_completions'?ChatReviewClient:CpaReviewClient;
    return new Client({apiKey:resolveProviderKey(entry.provider),baseUrl:entry.provider.base_url,model:entry.model,
      reasoningEffort:entry.reasoning_effort,maxTurns:config.max_turns,maxToolCalls:config.max_tool_calls});
  }
  entries(config){return this.client&&!config.models?[{id:'fixture',model:this.client.model||'codex-auto-review',timeout_ms:config.timeout_ms||90000}]:modelEntries(config);}
  state(entry){return this.health.get(modelFingerprint(entry))||{status:'unknown'};}
  record(entry,started,error=null){
    const key=modelFingerprint(entry),old=this.health.get(key)||{};
    this.health.set(key,{status:error?'error':'healthy',checked_at:new Date().toISOString(),duration_ms:Date.now()-started,
      last_success:error?old.last_success:new Date().toISOString(),last_error:error?reason(error):null});
  }
  view(){
    const c=this.store.view(),raw=this.store.read();
    return {...c,models:c.models.map(m=>{
      const entry={...m,provider:raw.providers.find(p=>p.id===m.provider_id)};
      return {...m,health:!m.enabled||!entry.provider?.enabled?{status:'disabled'}:this.probes.has(modelFingerprint(entry))?{...this.state(entry),status:'checking'}:this.state(entry)};
    })};
  }
  async probe(entry,config){
    const key=modelFingerprint(entry);
    if(this.probes.has(key))return this.probes.get(key);
    const run=async()=>{
      const started=Date.now(),d=deadline(Math.min(entry.timeout_ms,30000));
      let invoked=0;
      try {
        const result=await this.createClient(entry,config).complete({
          instructions:'Health check. Call guardian_probe with empty arguments exactly once, then return a valid JSON assessment with outcome allow. No real action is authorized.',
          prompt:'Check the mock tool and structured output.',
          schema:GUARDIAN_OUTPUT_SCHEMA,tools:[{type:'function',name:'guardian_probe',description:'Return the mock fixture',parameters:{type:'object',properties:{},additionalProperties:false}}],
          invokeTool:async()=>{invoked++;return '{"ok":true}';},signal:d.signal,
          onRequestRetry:extra=>this.audit?.({component:'guardian',event:'probe_request_retry',model:entry.model,provider:entry.provider?.name,...extra})});
        if(d.signal.aborted)throw d.signal.reason;
        if(invoked!==1||parseGuardianAssessment(result.text).outcome!=='allow')throw Error('Invalid health probe result');
        this.record(entry,started);
      }catch(error){const failure=d.signal.aborted?d.signal.reason:error;this.record(entry,started,failure);this.audit?.({component:'guardian',event:'probe_failed',model:entry.model,provider:entry.provider?.name,duration_ms:Date.now()-started,...reviewErrorDetails(failure)});}
      finally{d.close();}
    };
    const p=run().finally(()=>this.probes.delete(key));
    this.probes.set(key,p);return p;
  }
  async test(id){
    const config=this.getConfig();
    const entries=this.entries(config).filter(e=>!id||e.id===id);
    if(!entries.length)throw Error('No enabled review models');
    await Promise.all(entries.map(e=>this.probe(e,config)));
  }
  async recover(){
    const config=this.getConfig();
    if(!config.enabled)return;
    for(const entry of this.entries(config)){
      const state=this.state(entry);
      if(state.status==='error'&&Date.now()-Date.parse(state.checked_at)>=RECOVERY_MS)await this.probe(entry,config);
    }
  }
  async review({approval,action,reviewContext='',signal=null}){
    const config=this.getConfig();
    if(config?.enabled!==true)throw Error('Guardian reviewer is not enabled');
    const entries=this.entries(config);
    if(!entries.length)throw Error('No enabled Guardian models');
    const overall=deadline(config.timeout_ms||90000,signal);
    const dispatcher=new GuardianToolDispatcher({registry:this.toolRegistry,audit:this.audit});
    const emit=(event,extra={})=>this.audit?.({component:'guardian',event,approval_id:approval.approval_id,intent_sha256:approval.intent_sha256,...extra});
    let last;
    try {
      // Prefer the first configured healthy or unknown model; failed models recover via probes.
      const ready=entries.filter(e=>this.state(e).status!=='error');
      const ordered=ready.length?[...ready,...entries.filter(e=>!ready.includes(e))]:entries;
      for(const entry of ordered){
        if(overall.signal.aborted)throw overall.signal.reason;
        const d=deadline(entry.timeout_ms,overall.signal),started=Date.now();
        let toolInvocations=0;
        const info={model:entry.model,provider:entry.provider?.name,reasoning_effort:entry.reasoning_effort};
        emit('review_requested',info);
        try {
          const client=this.createClient(entry,config);
          const attempts=ordered.length>1?1:Math.min(3,Math.max(1,Number(config.max_attempts)||2));
          for(let attempt=1;attempt<=attempts;attempt++){
            try{
              const result=await client.complete({instructions:guardianInstructions(),prompt:guardianReviewPrompt({action,reviewContext}),
                schema:GUARDIAN_OUTPUT_SCHEMA,tools:dispatcher.availableTools(),invokeTool:(name,args,{signal:toolSignal}={})=>{
                  toolInvocations++;
                  return dispatcher.invoke(name,args,{approvalId:approval.approval_id,workspaceHandle:action.workspace_handle,signal:toolSignal});
                },signal:d.signal,onRequestRetry:extra=>emit('review_request_retry',{...info,...extra,tool_invocations:toolInvocations})});
              if(d.signal.aborted)throw d.signal.reason;
              let assessment;
              try{assessment=parseGuardianAssessment(result.text);}catch(error){error.guardianKind='parse';throw error;}
              this.record(entry,started);
              emit(assessment.outcome==='allow'?'review_allowed':'review_denied',{...info,outcome:assessment.outcome,risk_level:assessment.risk_level,user_authorization:assessment.user_authorization,rounds:result.rounds,tool_calls:result.toolCalls,attempt_count:attempt});
              return assessment;
            }catch(error){
              if(d.signal.aborted||attempt===attempts||!mayRetryGuardian(error,{toolInvocations}))throw error;
              emit('review_retry',{...info,attempt_count:attempt,error_name:error?.name||'Error',...reviewErrorDetails(error)});
              await waitForGuardianRetry(attempt,{signal:d.signal});
            }
          }
        }catch(error){
          if(toolInvocations>0&&error&&typeof error==='object')error.guardianReviewToolInvocations=toolInvocations;
          const failure=d.signal.aborted?d.signal.reason:error;
          if(!signal?.aborted)this.record(entry,started,failure);
          emit('review_model_failed',{...info,error_name:failure?.name||'Error',...reviewErrorDetails(failure),duration_ms:Date.now()-started,tool_invocations:toolInvocations});
          last=error;
          if(toolInvocations>0||overall.signal.aborted)throw error;
        }finally{d.close();}
      }
      throw last||Error('Guardian review failed');
    }catch(error){
      emit(overall.signal.aborted?'review_timeout_or_cancelled':'review_failed',{error_name:error?.name||'Error',...reviewErrorDetails(overall.signal.aborted?overall.signal.reason:error)});
      throw error;
    }finally{overall.close();}
  }
}
