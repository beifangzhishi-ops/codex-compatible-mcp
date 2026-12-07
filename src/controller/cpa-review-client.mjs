// The CPA Responses transport and tool-result loop. No server-side response
// persistence dependency: call_id-bearing assistant messages are replayed.
import { setTimeout as sleep } from 'node:timers/promises';
const DEFAULT_MAX_TURNS = 32;
const DEFAULT_MAX_TOOL_CALLS = 64;
const DEFAULT_MAX_INPUT_BYTES = 2 * 1024 * 1024;
const REQUEST_ATTEMPTS = 5;

const networkDetail = value => /TLS handshake|SSL handshake/i.test(value) ? 'tls_handshake' : /ECONNRESET|connection reset|socket hang up|UND_ERR_SOCKET|unexpected EOF/i.test(value) ? 'connection_reset' : /ETIMEDOUT|timeout|timed out/i.test(value) ? 'network_timeout' : /EAI_AGAIN|ENOTFOUND/i.test(value) ? 'dns_failure' : /ECONNREFUSED/i.test(value) ? 'connection_refused' : null;
export function reviewErrorDetails(error) {
  const message = String(error?.message || '');
  const codes = ['tls_handshake','connection_reset','network_timeout','dns_failure','connection_refused','connection_failed','invalid_response_json'];
  const messages = {
    'Guardian turn limit exceeded':'turn_limit', 'Guardian tool-call budget exceeded':'tool_call_limit',
    'Guardian reviewer input budget exceeded':'input_budget', 'Invalid reviewer tool call':'invalid_tool_call',
    'CPA reviewer returned unknown or duplicate tool call':'invalid_tool_call', 'Incomplete reviewer response':'incomplete_response',
    'CPA reviewer response lacks output':'missing_output', 'CPA reviewer returned no final message':'missing_final_message',
    'Reviewer returned no final message':'missing_final_message', 'Reviewer API key is not configured':'configuration_error',
    'CPA reviewer API key is not configured':'configuration_error',
  };
  const category = error?.guardianKind === 'parse' ? 'invalid_assessment' : error?.name === 'TimeoutError' ? 'timeout' : error?.name === 'AbortError' ? 'cancelled' : codes.includes(error?.guardianCode) ? error.guardianCode : error?.httpStatus ? 'http_error' : error instanceof TypeError ? 'connection_failed' : Object.hasOwn(messages,message) ? messages[message] : 'review_error';
  return {error_category:category,...(Number.isInteger(error?.httpStatus)?{http_status:error.httpStatus}:{}),...(Number.isInteger(error?.requestAttempts)?{request_attempts:error.requestAttempts}:{}),...(Number.isInteger(error?.requestRound)?{request_round:error.requestRound}:{})};
}

function errorStatus(response, data) {
  const error = new Error('Reviewer HTTP ' + response.status);
  error.httpStatus = response.status;
  const detail = networkDetail(String(data?.error?.message || data?.error || data?.message || ''));
  if (response.status === 500 && detail) error.guardianCode = detail;
  const retryAfter = response.headers?.get?.('retry-after');
  if (retryAfter) {
    const ms = /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter)*1000 : Date.parse(retryAfter)-Date.now();
    if (Number.isFinite(ms) && ms >= 0) error.retryAfterMs = ms;
  }
  return error;
}

function retryableRequest(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return false;
  if (error?.httpStatus) return [408,429,502,503,504].includes(error.httpStatus) || (error.httpStatus===500 && !!error.guardianCode);
  return error instanceof TypeError;
}

function messageText(output) {
  return output.filter((item) => item?.type === 'message')
    .flatMap((item) => item.content || [])
    .filter((item) => item.type === 'output_text')
    .map((item) => item.text || '')
    .join('\n').trim();
}

function toolErrorResult(error) {
  // Ordinary tool errors are results for the reviewer to consider or repair,
  // not an excuse to bypass the actual tool or invoke a parallel executor.
  return JSON.stringify({
    isError: true,
    message: String(error?.message || error || 'Tool failed').slice(0, 900),
  });
}

function abortableToolResult(operation, signal) {
  if (!signal) return operation;
  if (signal.aborted) return Promise.reject(signal.reason || new Error('Guardian review cancelled'));
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('Guardian review cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(operation).then(
      (result) => { signal.removeEventListener('abort', abort); resolve(result); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

export class CpaReviewClient {
  constructor({
    apiKey, model = 'codex-auto-review',
    baseUrl = 'http://127.0.0.1:8317/v1',
    fetchImpl = fetch, maxTurns = DEFAULT_MAX_TURNS,
    maxToolCalls = DEFAULT_MAX_TOOL_CALLS, maxInputBytes = DEFAULT_MAX_INPUT_BYTES, reasoningEffort = "default", sleepImpl = sleep,
  } = {}) {
    this.apiKey = apiKey;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
    this.maxTurns = maxTurns;
    this.maxToolCalls = maxToolCalls;
    this.maxInputBytes = maxInputBytes;
    this.sleepImpl = sleepImpl;
  }

  async requestJson(endpoint, options, {round, onRequestRetry} = {}) {
    const {signal}=options;
    for(let attempt=1; attempt<=REQUEST_ATTEMPTS; attempt++) {
      if(signal?.aborted) throw signal.reason;
      try {
        const response=await this.fetchImpl(this.baseUrl+endpoint,options);
        let data;
        try { data=await response.json(); } catch(error) { if(error instanceof TypeError && response.ok) throw error; if(response.ok) throw Object.assign(Error('Invalid reviewer JSON response'),{guardianCode:'invalid_response_json'}); data={}; }
        if(!response.ok) throw errorStatus(response,data);
        return data;
      } catch(error) {
        if(signal?.aborted) throw signal.reason;
        if(error instanceof TypeError) error.guardianCode=networkDetail(String(error.cause?.code||'')+' '+String(error.cause?.message||'')+' '+error.message)||'connection_failed';
        error.requestAttempts=attempt;
        error.requestRound=round;
        error.guardianRequestFailed=true;
        if(attempt===REQUEST_ATTEMPTS || !retryableRequest(error)) throw error;
        const delay=error.retryAfterMs ?? Math.round(500 * 2**(attempt-1) * (0.9+Math.random()*0.2));
        onRequestRetry?.({round,attempt,next_attempt:attempt+1,delay_ms:delay,...reviewErrorDetails(error)});
        await this.sleepImpl(Math.min(delay,2147483647),undefined,{signal});
      }
    }
  }

  async complete({ instructions, prompt, schema = null, tools, invokeTool, signal, onRequestRetry }) {
    if (!this.apiKey) throw new Error('CPA reviewer API key is not configured');
    const requestTools = tools || [];
    const validTools = new Set(requestTools.map((tool) => tool.name));
    const seenCalls = new Set();
    const history = [{ role: 'developer', content: instructions }, { role: 'user', content: prompt }];
    let toolCalls = 0;
    for (let round = 0; round < this.maxTurns; round++) {
      if (signal?.aborted) throw signal.reason || new Error('Guardian review cancelled');
      const input = JSON.stringify(history);
      if (Buffer.byteLength(input, 'utf8') > this.maxInputBytes) {
        throw new Error('Guardian reviewer input budget exceeded');
      }
      const data = await this.requestJson('/responses', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.apiKey,
          'Content-Type': 'application/json',
        },
        signal,
        body: JSON.stringify({
          model: this.model,
          store: true,
          ...(this.reasoningEffort !== "default" ? { reasoning: { effort: this.reasoningEffort } } : {}),
          parallel_tool_calls: false,
          tools: requestTools,
          input: history,
          tool_choice: 'auto',
          ...(schema ? {
            text: {
              format: {
                type: 'json_schema',
                name: 'guardian_assessment',
                strict: false,
                schema,
              },
            },
          } : {}),
        }),
      }, {round:round+1,onRequestRetry});
      if (['failed','incomplete','cancelled'].includes(data.status)) throw new Error('Incomplete reviewer response');
      if (!Array.isArray(data.output)) throw new Error('CPA reviewer response lacks output');
      history.push(...data.output);
      const calls = data.output.filter((item) => item?.type === 'function_call');
      if (calls.length === 0) {
        const result = messageText(data.output);
        if (!result) throw new Error('CPA reviewer returned no final message');
        return { text: result, rounds: round + 1, toolCalls };
      }
      for (const call of calls) {
        if (++toolCalls > this.maxToolCalls) throw new Error('Guardian tool-call budget exceeded');
        if (!call.call_id || seenCalls.has(call.call_id) || !validTools.has(call.name)) {
          throw new Error('CPA reviewer returned unknown or duplicate tool call');
        }
        seenCalls.add(call.call_id);
        let args;
        let toolResult;
        try {
          args = JSON.parse(call.arguments || '{}');
          if (args === null || typeof args !== 'object' || Array.isArray(args)) {
            throw new Error('Tool arguments must be a JSON object');
          }
        } catch {
          toolResult = toolErrorResult(new Error('Tool arguments must be valid JSON object'));
        }
        if (toolResult === undefined) {
          try {
            toolResult = await abortableToolResult(
              invokeTool(call.name, args, { signal }), signal,
            );
          } catch (error) {
            if (signal?.aborted) throw signal.reason || error;
            toolResult = toolErrorResult(error);
          }
        }
        const resultPayload = Array.isArray(toolResult)
          ? toolResult : String(toolResult);
        history.push({
          type: 'function_call_output',
          call_id: call.call_id,
          output: Array.isArray(resultPayload)
            ? resultPayload : resultPayload.slice(0, 20_000),
        });
      }
    }
    throw new Error('Guardian turn limit exceeded');
  }
}

// Chat Completions uses assistant tool_calls and tool messages instead of Responses items.
export class ChatReviewClient extends CpaReviewClient {
  async complete({ instructions, prompt, schema=null, tools=[], invokeTool, signal, onRequestRetry }) {
    if (!this.apiKey) throw Error('Reviewer API key is not configured');
    const history=[{role:'system',content:instructions},{role:'user',content:prompt}];
    const allowed=new Set(tools.map(t=>t.name)), seen=new Set();
    let toolCalls=0;
    for(let round=0;round<this.maxTurns;round++) {
      if(signal?.aborted) throw signal.reason;
      if(Buffer.byteLength(JSON.stringify(history),'utf8')>this.maxInputBytes) throw Error('Guardian reviewer input budget exceeded');
      const data=await this.requestJson('/chat/completions',{
        method:'POST',headers:{Authorization:'Bearer '+this.apiKey,'Content-Type':'application/json'},signal,
        body:JSON.stringify({model:this.model,messages:history,tools:tools.map(({type,...fn})=>({type:'function',function:fn})),tool_choice:'auto',
          ...(this.reasoningEffort && this.reasoningEffort!=='default'?{reasoning_effort:this.reasoningEffort}:{}),
          ...(schema?{response_format:{type:'json_object'}}:{})})
      },{round:round+1,onRequestRetry});
      const message=data.choices?.[0]?.message;
      if(!message || data.choices[0].finish_reason==='length' || message.refusal) throw Error('Incomplete reviewer response');
      const calls=message.tool_calls||[];
      if(!calls.length) {
        if(typeof message.content!=='string'||!message.content.trim()) throw Error('Reviewer returned no final message');
        return {text:message.content,rounds:round+1,toolCalls};
      }
      history.push({role:'assistant',content:message.content??null,tool_calls:calls,...(message.reasoning_content?{reasoning_content:message.reasoning_content}:{})});
      for(const call of calls) {
        const name=call.function?.name;
        if(++toolCalls>this.maxToolCalls) throw Error('Guardian tool-call budget exceeded');
        if(!call.id || seen.has(call.id)||!allowed.has(name)) throw Error('Invalid reviewer tool call');
        seen.add(call.id);
        let args,result;
        try{args=JSON.parse(call.function.arguments||'{}');if(!args||Array.isArray(args)||typeof args!=='object')throw Error('Invalid tool arguments');}
        catch(error){result=toolErrorResult(error);}
        if(result===undefined) {
          try{result=await abortableToolResult(invokeTool(name,args,{signal}),signal);}
          catch(error){if(signal?.aborted)throw error;result=toolErrorResult(error);}
        }
        if(Array.isArray(result)) {
          const parts=result.map(p=>p.type==='input_image'?{type:'image_url',image_url:{url:p.image_url}}:{type:'text',text:String(p.text||'')});
          history.push({role:'tool',tool_call_id:call.id,content:parts});
        } else history.push({role:'tool',tool_call_id:call.id,content:String(result).slice(0,20000)});
      }
    }
    throw Error('Guardian turn limit exceeded');
  }
}
