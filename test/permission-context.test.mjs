import test from 'node:test';
import assert from 'node:assert/strict';
import { EnvironmentRegistry } from '../src/runtime/environment-registry.mjs';
import { workspacePermissionContext, withWorkspacePermissions, withTransferPermissions } from '../src/tools/permission-context.mjs';
import { runReviewerTool } from '../src/controller/guardian-tool-context.mjs';

function fixture() {
  const environmentRegistry = new EnvironmentRegistry({ resolvePaths: false });
  environmentRegistry.register({ id: 'primary', platform: 'windows', permissionProfile: 'workspace-write' });
  environmentRegistry.register({ id: 'other', platform: 'linux', permissionProfile: 'read-only' });
  environmentRegistry.register({ id: 'full', platform: 'windows', permissionProfile: 'full-access' });
  let enabled = true;
  return {
    environmentRegistry,
    guardianReviewer: { isEnabled: () => enabled },
    setReview: value => { enabled = value; },
    workspaceHandleManager: { resolve(handle) {
      if (!['primary', 'other', 'full'].includes(handle)) throw new Error('invalid handle');
      return { environment_id: handle };
    } },
  };
}

test('permission context follows the current workspace and review configuration', () => {
  const runtime = fixture();
  const normal = workspacePermissionContext(runtime, {}, { workspace_handle: 'primary' });
  assert.equal(normal, 'Shell sandbox: workspace-write | Read: host | Write: workspace+allowed temp | Approval: auto-review | Admin: one-shot request');
  assert.match(workspacePermissionContext(runtime, {}, { workspace_handle: 'other' }), /read-only.*Write: none.*Admin: unavailable/);
  assert.match(workspacePermissionContext(runtime, {}, { workspace_handle: 'full' }), /full-access.*Write: host/);
  runtime.setReview(false);
  assert.match(workspacePermissionContext(runtime, {}, { workspace_handle: 'primary' }), /Approval: manual/);
  runtime.setReview(true);
  assert.match(runReviewerTool(() => workspacePermissionContext(runtime, {}, { workspace_handle: 'primary' })), /manual \(reviewer\)/);
  assert.equal(workspacePermissionContext(runtime, { environment_id: 'other', workspace_handle: 'primary' }), null);
  assert.equal(workspacePermissionContext(runtime, {}, { workspace_handle: 'invalid' }), null);
  assert.equal(workspacePermissionContext(runtime), null);
});

test('effective execution never replaces the Worker baseline or implies a future grant', () => {
  const runtime = fixture();
  const args = { workspace_handle: 'primary' };
  const text = { content: [{ type: 'text', text: 'output' }], structuredContent: { execution_profile: 'admin-elevated' } };
  const result = withWorkspacePermissions(runtime, text, args);
  assert.match(result.content[0].text, /Shell sandbox: workspace-write.*Execution: admin-elevated \(this command\/session\)/);
  assert.match(result.structuredContent.permission_context, /admin-elevated/);
  assert.match(withWorkspacePermissions(runtime, { ...text, structuredContent: { execution_profile: 'full-access' } }, args).content[0].text, /Execution: full-access/);
  assert.doesNotMatch(withWorkspacePermissions(runtime, { ...text, structuredContent: {} }, args).content[0].text, /Execution:/);
  const failure = { isError: true, content: [{ type: 'text', text: 'failed' }] };
  assert.equal(withWorkspacePermissions(runtime, failure, args).isError, true);
  assert.equal(withWorkspacePermissions(runtime, failure, { workspace_handle: 'invalid' }), failure);
});

test('image-only results preserve their wire format; transfer labels both permissions', () => {
  const runtime = fixture();
  const image = { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }], _meta: { workspace_handle: 'primary' } };
  const result = withWorkspacePermissions(runtime, image);
  assert.deepEqual(result.content, image.content);
  assert.match(result._meta.permission_context, /workspace-write/);
  const transfer = { content: [{ type: 'text', text: 'transfer' }], structuredContent: { source_handle: 'primary', target_handle: 'other' } };
  const annotated = withTransferPermissions(runtime, transfer);
  assert.match(annotated.content[0].text, /source: Shell sandbox: workspace-write/);
  assert.match(annotated.content[0].text, /target: Shell sandbox: read-only/);
});
