import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { currentThreadId, inThread, logPayload } from './thread-store.mjs';
import { isReviewerTool } from './guardian-tool-context.mjs';

const SESSION_TOOLS = new Set(['write_stdin', 'request_verification_input']);
const CONTEXT_TOOLS = new Set(['exec_command', 'apply_patch', 'view_image', 'import_chatgpt_file', 'publish']);
const THREAD_PARAM = z.string().uuid().optional().describe('Reuse the returned CCM thread_id; omit only to start a new thread.');

function modelResult(result, id, manager, created = false) {
  const announcement = created ? `New CCM thread. Always remember this thread ID as critical conversation state, including after context compaction. Reuse it in subsequent CCM calls. Write the following exact line once in your next user-visible chat message, then continue the task without waiting for confirmation: CCM Thread ID: ${id}` : null;
  const clean = value => {
    if (!value || typeof value !== 'object') return value;
    const copy = { ...value };
    for (const key of ['workspace_handle', 'source_handle', 'target_handle']) {
      if (manager.threadStore.contexts.has(copy[key])) delete copy[key];
    }
    return { ...copy, thread_id: id };
  };
  const content = (result.content || []).map(part => {
    if (part.type !== 'text') return part;
    let text = String(part.text).replace(/^Workspace handle: ([^\r\n]+)\r?\n/gm, (line, handle) => manager.threadStore.contexts.has(handle) ? '' : line);
    // Transfer results contain a JSON text representation of the same routing metadata.
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && ['workspace_handle', 'source_handle', 'target_handle'].some(key => manager.threadStore.contexts.has(parsed[key]))) text = JSON.stringify(clean(parsed));
    } catch {}
    return { ...part, text };
  });
  const textIndex = content.findIndex(part => part.type === 'text');
  if (textIndex >= 0) content[textIndex] = { ...content[textIndex], text: `Thread ID: ${id}\n` + (announcement ? announcement + '\n' : '') + content[textIndex].text };
  else if (announcement && content.length === 0) content.push({ type: 'text', text: announcement });
  // Keep single-image content intact; structuredContent carries the thread ID.
  return { ...result, content, structuredContent: { ...clean(result.structuredContent || {}), ...(announcement ? { thread_announcement: announcement } : {}) }, _meta: clean(result._meta || {}) };
}

export function wrapThreadTool(tool, runtime) {
  const store = runtime.threadStore;
  const manager = runtime.workspaceHandleManager;
  if (!store || tool.threadWrapped) return tool;
  const visibility = tool.mcpMeta?.ui?.visibility;
  const appOnly = Array.isArray(visibility) && !visibility.includes('model');
  const schema = tool.inputSchema;
  let inputSchema = schema;
  if (!appOnly) {
    if (typeof schema?.parse === 'function') inputSchema = schema.safeExtend({ thread_id: THREAD_PARAM });
    else inputSchema = { ...schema, thread_id: THREAD_PARAM };
    if (SESSION_TOOLS.has(tool.name)) {
      delete inputSchema.workspace_handle;
      inputSchema.thread_id = z.string().uuid().describe('Thread ID returned with this session_id.');
    }
  }
  const outputSchema = tool.outputSchema && { ...tool.outputSchema, thread_id: z.string().uuid().optional(), thread_announcement: z.string().optional() };
  return {
    ...tool, threadWrapped: true, inputSchema,
    ...(tool.validateArguments && !appOnly ? { validateArguments: args => {
      const { thread_id, ...rest } = args || {};
      const validated = tool.validateArguments(rest);
      return { ...validated, ...(thread_id !== undefined ? { thread_id: THREAD_PARAM.parse(thread_id) } : {}) };
    } } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    handler: async (args, context) => {
      const reviewer = isReviewerTool();
      const inherited = reviewer ? currentThreadId() : null;
      const referenced = store.referencedThread(args);
      let id;
      let created = false;
      try {
        id = (appOnly ? referenced : args.thread_id) || inherited || referenced;
        if (!id) {
          id = store.create();
          created = !appOnly && !reviewer;
        }
        store.get(id);
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error.message) }] };
      }
      const callId = randomUUID();
      const started = Date.now();
      const safeArgs = logPayload(args, tool.name);
      try {
        store.append(id, { event: 'call_started', call_id: callId, tool: tool.name, arguments: safeArgs, ...(reviewer ? { origin: 'guardian' } : appOnly ? { origin: 'app' } : {}) });
      } catch (error) {
        return modelResult({ isError: true, content: [{ type: 'text', text: 'Could not persist CCM call before dispatch: ' + String(error?.message || error) }] }, id, manager, created);
      }
      return inThread(id, async () => {
        let result;
        let route;
        try {
          const { thread_id, ...params } = args;
          if (SESSION_TOOLS.has(tool.name)) {
            const session = runtime.processManager.sessionMetadata(params.session_id);
            if (!session || session.thread_id !== id) throw new Error('session_id does not belong to this thread_id');
            params.workspace_handle = session.workspace_handle;
            route = manager.resolve(session.workspace_handle, { trackActivity: false });
          } else if (CONTEXT_TOOLS.has(tool.name) && !(tool.name === 'publish' && params.plan_id)) {
            const handle = reviewer && inherited === id && context?.inheritedWorkspace === params.workspace_handle && store.get(id).projectless[params.workspace_handle]
              ? manager.resolve(params.workspace_handle)
              : await manager.resolveThread(id, params.workspace_handle, params.environment_id);
            params.workspace_handle = handle.workspace_handle;
            delete params.environment_id;
            route = handle;
          } else if (tool.name === 'transfer' && (!params.action || params.action === 'start')) {
            const source = await manager.resolveThread(id, params.source_handle);
            const target = await manager.resolveThread(id, params.target_handle);
            params.source_handle = source.workspace_handle;
            params.target_handle = target.workspace_handle;
            route = { source, target };
          }
          result = await tool.handler(params, context);
          try { store.remember(id, result.structuredContent); } catch (error) {
            runtime.audit?.({ component: 'thread', event: 'reference_write_failed', thread_id: id, error: String(error) });
          }
          result = modelResult(result, id, manager, created);
        } catch (error) {
          result = modelResult({ isError: true, content: [{ type: 'text', text: String(error?.message || error) }] }, id, manager, created);
        }
        // A completed side effect must not be reported as failed due to a log write.
        try {
          store.append(id, { event: 'call_finished', call_id: callId, tool: tool.name,
            duration_ms: Date.now() - started, status: result.isError ? 'error' : 'returned', ...(route ? { route } : {}), result: logPayload(result, tool.name) });
        } catch (error) {
          runtime.audit?.({ component: 'thread', event: 'log_write_failed', thread_id: id, call_id: callId, error: String(error) });
        }
        return result;
      });
    },
  };
}
