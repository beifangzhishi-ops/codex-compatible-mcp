import test from 'node:test';
import assert from 'node:assert/strict';
import { CpaReviewClient, ChatReviewClient, reviewErrorDetails } from '../src/controller/cpa-review-client.mjs';
import { mayRetryGuardian } from '../src/controller/guardian-retry.mjs';

const tools=[{type:'function',name:'probe',parameters:{type:'object',properties:{}}}];
const ok=data=>({ok:true,json:async()=>data});
const http=(status,data={},retryAfter=null)=>({ok:false,status,headers:{get:()=>retryAfter},json:async()=>data});
const finalResponses=ok({output:[{type:'message',content:[{type:'output_text',text:'{"outcome":"allow"}'}]}]});
const finalChat=ok({choices:[{finish_reason:'stop',message:{content:'{"outcome":"allow"}'}}]});
for(const [Client,toolResponse,final] of [
  [CpaReviewClient,ok({output:[{type:'function_call',name:'probe',call_id:'call1',arguments:'{}'}]}),finalResponses],
  [ChatReviewClient,ok({choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[{id:'call1',type:'function',function:{name:'probe',arguments:'{}'}}]}}]}),finalChat],
]) {
  test(Client.name+' retries the same round without repeating executed tools',async()=>{
    let invocations=0;const bodies=[],retries=[];
    const client=new Client({apiKey:'fixture',sleepImpl:async()=>{},fetchImpl:async(_url,options)=>{
      bodies.push(options.body);
      if(bodies.length===1)return toolResponse;
      if(bodies.length===2)return http(500,{error:{message:'TLS handshake: EOF secret-example'}});
      if(bodies.length===3)throw new TypeError('fetch failed',{cause:{code:'ECONNRESET'}});
      if(bodies.length===4)return http(503);
      if(bodies.length===5)return http(429,{},'2');
      return final;
    }});
    const result=await client.complete({instructions:'test',prompt:'test',tools,invokeTool:async()=>{invocations++;return 'tool-result';},onRequestRetry:e=>retries.push(e)});
    assert.equal(result.rounds,2);assert.equal(invocations,1);assert.equal(bodies.length,6);
    assert.ok(bodies.slice(1).every(body=>body===bodies[1]));
    assert.deepEqual(retries.map(e=>e.error_category),['tls_handshake','connection_reset','http_error','http_error']);
    assert.deepEqual(retries.map(e=>e.next_attempt),[2,3,4,5]);
    assert.equal(retries[3].delay_ms,2000);
    assert.doesNotMatch(JSON.stringify(retries),/secret-example/);
  });
  test(Client.name+' limits a failing request to five attempts and does not replay a full review',async()=>{
    let attempts=0;const client=new Client({apiKey:'fixture',sleepImpl:async()=>{},fetchImpl:async()=>{attempts++;return http(502);}});
    await assert.rejects(client.complete({instructions:'test',prompt:'test',tools}),error=>{
      assert.equal(error.requestAttempts,5);assert.equal(mayRetryGuardian(error),false);return true;
    });assert.equal(attempts,5);
  });
  test(Client.name+' does not retry auth errors or unclassified HTTP 500',async()=>{
    for(const status of [401,403,400,500]){
      let attempts=0;const client=new Client({apiKey:'fixture',sleepImpl:async()=>{},fetchImpl:async()=>{attempts++;return http(status,{error:{message:'private data'}});}});
      await assert.rejects(client.complete({instructions:'test',prompt:'test',tools}),error=>{
        assert.equal(mayRetryGuardian(error),false);return true;
      });assert.equal(attempts,1);
    }
  });
  test(Client.name+' cancellation stops request backoff',async()=>{
    const controller=new AbortController();let attempts=0;
    const client=new Client({apiKey:'fixture',fetchImpl:async()=>{attempts++;return http(503);}});
    await assert.rejects(client.complete({instructions:'test',prompt:'test',tools,signal:controller.signal,onRequestRetry:()=>controller.abort()}),{name:'AbortError'});
    assert.equal(attempts,1);
  });
  test(Client.name+' rejects duplicate tool IDs without invoking twice',async()=>{
    let invoked=0;
    const client=new Client({apiKey:'fixture',fetchImpl:async()=>toolResponse});
    await assert.rejects(client.complete({instructions:'test',prompt:'test',tools,invokeTool:async()=>{invoked++;return 'ok';}}),error=>reviewErrorDetails(error).error_category==='invalid_tool_call');
    assert.equal(invoked,1);
  });
  test(Client.name+' classifies turn and tool budgets separately',async()=>{
    const client=new Client({apiKey:'fixture',maxTurns:1,fetchImpl:async()=>toolResponse});
    await assert.rejects(client.complete({instructions:'test',prompt:'test',tools,invokeTool:async()=>''}),error=>reviewErrorDetails(error).error_category==='turn_limit');
    client.maxToolCalls=0;
    await assert.rejects(client.complete({instructions:'test',prompt:'test',tools,invokeTool:async()=>''}),error=>reviewErrorDetails(error).error_category==='tool_call_limit');
  });
}
