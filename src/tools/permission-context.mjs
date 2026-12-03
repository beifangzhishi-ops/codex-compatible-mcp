import { publicSandboxScopes } from '../runtime/environment-registry.mjs';
import { isReviewerTool } from '../controller/guardian-tool-context.mjs';

// Display facts only. Never authorize an operation or resolve/create a new context here.
export function workspacePermissionContext(runtime, value = {}, args = {}) {
  try {
    const handle = value.workspace_handle || args.workspace_handle;
    const context = handle && runtime.workspaceHandleManager?.resolve?.(handle, { trackActivity: false });
    const id = context?.environment_id || value.environment_id;
    if (!id || (context && value.environment_id && value.environment_id !== id)) return null;
    const environment = runtime.environmentRegistry.resolve(id);
    if (!environment?.permissionProfile) return null;
    const profile = environment.permissionProfile;
    const { sandbox_read_scope: read, sandbox_write_scope: write } = publicSandboxScopes(profile);
    const writeLabel = write === 'context_root' ? 'workspace' + (environment.platform === 'windows' ? '+allowed temp' : '') : write;
    const review = isReviewerTool() ? 'manual (reviewer)' : runtime.guardianReviewer?.isEnabled?.() === true ? 'auto-review' : 'manual';
    const admin = environment.platform === 'windows' && profile === 'workspace-write' ? 'one-shot request' : 'unavailable';
    return 'Shell sandbox: ' + profile + ' | Read: ' + read + ' | Write: ' + writeLabel +
      ' | Approval: ' + review + ' | Admin: ' + admin +
      (value.execution_profile && value.execution_profile !== profile ? ' | Execution: ' + value.execution_profile + ' (this command/session)' : '');
  } catch {
    // A missing/revoked handle or stale Worker must not mask the original tool outcome.
    return null;
  }
}

export function withWorkspacePermissions(runtime, result, args = {}, value = result.structuredContent || result._meta || {}) {
  const context = workspacePermissionContext(runtime, value, args);
  if (!context) return result;
  const first = result.content?.findIndex(item => item.type === 'text') ?? -1;
  if (first < 0) {
    // Keep image-only MCP payloads intact for clients that require a single image.
    return { ...result, _meta: { ...result._meta, permission_context: context } };
  }
  return {
    ...result,
    content: result.content.map((item, index) => index === first ? { ...item, text: context + '\n' + item.text } : item),
    ...(result.structuredContent ? { structuredContent: { ...result.structuredContent, permission_context: context } } : {}),
  };
}

export function withTransferPermissions(runtime, result) {
  const value = result.structuredContent || {};
  const lines = ['source', 'target'].flatMap(role => {
    const handle = value[role + '_handle'];
    if (!handle) return [];
    const context = workspacePermissionContext(runtime, {}, { workspace_handle: handle });
    return context ? [role + ': ' + context] : [];
  });
  if (!lines.length) return result;
  const context = lines.join('\n');
  return { ...result, content: result.content.map((item, index) => index === 0 && item.type === 'text' ? { ...item, text: context + '\n' + item.text } : item),
    structuredContent: { ...value, permission_context: context } };
}
