import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as z from 'zod/v4';
import { ApprovalManager } from '../src/controller/approval-manager.mjs';
import { GUARDIAN_OUTPUT_SCHEMA, parseGuardianAssessment } from '../src/controller/guardian-assessment.mjs';
import { guardianInstructions, guardianReviewPrompt } from '../src/controller/guardian-prompts.mjs';
import { CpaReviewClient } from '../src/controller/cpa-review-client.mjs';
import { GuardianReviewer } from '../src/controller/guardian-reviewer.mjs';
import { GuardianToolDispatcher } from '../src/controller/guardian-tool-dispatcher.mjs';
import { isReviewerTool, runReviewerTool } from '../src/controller/guardian-tool-context.mjs';
import { mayRetryGuardian } from '../src/controller/guardian-retry.mjs';
import { ToolRegistry } from '../src/tools/tool-registry.mjs';
import { createToolRegistry } from '../src/tools/index.mjs';
import { EnvironmentRegistry } from '../src/runtime/environment-registry.mjs';
import { RemoteProcessManager } from '../src/runtime/remote-process-manager.mjs';

const WORKSPACE_HANDLE = '00000000-0000-4000-8000-000000000001';

test('Guardian assessment matches Codex schema defaults and wrapped JSON parser', () => {
  assert.deepEqual(parseGuardianAssessment('{"outcome":"allow"}'), {
    outcome: 'allow', risk_level: 'low', user_authorization: 'unknown',
    rationale: 'Auto-review returned a low-risk allow decision.',
  });
  assert.equal(parseGuardianAssessment('Result: {"outcome":"deny"}\nDone').risk_level, 'high');
  assert.deepEqual(GUARDIAN_OUTPUT_SCHEMA.required, ['outcome']);
  assert.throws(() => parseGuardianAssessment('{"outcome":"approve"}'), /outcome/);
  assert.throws(() => parseGuardianAssessment('{"outcome":"allow","risk_level":"unsafe"}'), /risk_level/);
  assert.throws(() => parseGuardianAssessment('not json'), /valid JSON/);
});

test('Guardian instructions reuse Codex risk policy with approved main-model trust and permissions', () => {
  const instructions = guardianInstructions();
  assert.match(instructions, /Data Exfiltration/);
  assert.match(instructions, /Destructive Actions/);
  assert.match(instructions, /trust the main Host model/i);
  assert.match(instructions, /same effective/i);
  assert.doesNotMatch(instructions, /you can only run read-only commands/i);
});

test('Guardian prompt names the actual Windows administrator execution scope', () => {
  const prompt = guardianReviewPrompt({
    action: {
      cmd: 'whoami', run_as_admin: true, workspace_root: 'C:\\workspace',
      workspace_handle: WORKSPACE_HANDLE,
    },
    reviewContext: 'User requested Windows administrator identity inspection.',
  });
  assert.match(prompt, /"run_as_admin":true/);
  assert.match(prompt, /Unrestricted Windows administrator token/);
  assert.match(prompt, new RegExp(WORKSPACE_HANDLE));
  assert.match(prompt, /User requested Windows administrator identity inspection/);
  const ordinary = guardianReviewPrompt({ action: { cmd: 'whoami' } });
  assert.match(ordinary, /"run_as_admin":false/);
});

test('Guardian tool schemas cover every currently model-visible CCM tool', () => {
  const { registry } = createToolRegistry({});
  const advertised = new GuardianToolDispatcher({ registry }).availableTools();
  const names = new Set(advertised.map((tool) => tool.name));
  for (const name of ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'restart']) {
    assert.equal(names.has(name), true, name);
  }
  assert.equal(names.has('resolve_pending_action'), false);
  assert.equal(names.has('submit_verification_input'), false);
  assert.equal(names.size, advertised.length);
});

function makeRegistry(counter) {
  const registry = new ToolRegistry();
  for (const name of ['inspect_example_action', 'inspect_example_authorization']) {
    registry.register({
      name,
      inputSchema: { workspace_handle: z.string().uuid() },
      description: 'Return a disposable local fixture.',
      handler: async ({ workspace_handle: handle }) => {
        assert.equal(handle, WORKSPACE_HANDLE);
        assert.equal(isReviewerTool(), true);
        counter.push(name);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
  }
  registry.register({
    name: 'app_secret',
    mcpMeta: { ui: { visibility: ['app'] } },
    inputSchema: {},
    handler: async () => { throw new Error('App-only tool must not execute'); },
  });
  return registry;
}

function response(output) {
  return { ok: true, json: async () => ({ output }) };
}

function call(name, callId) {
  return { type: 'function_call', name, call_id: callId, arguments: '{}' };
}

test('CPA stateless history replay executes two original registry tools, then returns allow', async () => {
  const requests = [];
  const calls = [];
  const outputs = [
    [call('inspect_example_action', 'first')],
    [call('inspect_example_authorization', 'second')],
    [{ type: 'message', content: [{ type: 'output_text', text: '{"outcome":"allow"}' }] }],
  ];
  const client = new CpaReviewClient({
    apiKey: 'fixture-only-not-a-secret',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      return response(outputs[requests.length - 1]);
    },
  });
  const reviewer = new GuardianReviewer({
    config: { enabled: true, timeout_ms: 5000 },
    client,
    toolRegistry: makeRegistry(calls),
  });
  const result = await reviewer.review({
    approval: { approval_id: 'approval1', intent_sha256: 'fixture-hash' },
    action: {
      workspace_handle: WORKSPACE_HANDLE,
      cmd: 'Write-Output fixture',
      workspace_root: 'C:\\workspace', workspace_id: 'workspace',
      environment_id: 'fixture-worker',
    },
    reviewContext: 'The real user authorized a harmless fixture test.',
  });
  assert.equal(result.outcome, 'allow');
  assert.deepEqual(calls, ['inspect_example_action', 'inspect_example_authorization']);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].input.at(-1).call_id, 'first');
  assert.equal(requests[2].input.at(-1).call_id, 'second');
  assert.equal(requests[0].tools.length, 2);
  assert.equal(requests[0].model, 'codex-auto-review');
  assert.equal(requests[0].previous_response_id, undefined);
});

test('Guardian tool dispatcher uses same effective non-read-only tool handler', async () => {
  let writableEffect = 0;
  const observedHandles = [];
  const registry = new ToolRegistry();
  registry.register({
    name: 'modify_fixture',
    description: 'Modify an in-memory fixture.',
    inputSchema: { workspace_handle: z.string().uuid(), delta: z.number() },
    handler: async ({ delta, workspace_handle }) => {
      assert.equal(isReviewerTool(), true);
      observedHandles.push(workspace_handle);
      writableEffect += delta;
      return { structuredContent: { modified: writableEffect } };
    },
  });
  const dispatcher = new GuardianToolDispatcher({ registry });
  assert.equal(dispatcher.availableTools()[0].name, 'modify_fixture');
  await dispatcher.invoke('modify_fixture', { delta: 2 }, { workspaceHandle: WORKSPACE_HANDLE });
  assert.equal(writableEffect, 2);
  const otherHandle = '00000000-0000-4000-8000-000000000002';
  await dispatcher.invoke('modify_fixture', { delta: 2, workspace_handle: otherHandle }, {
    workspaceHandle: WORKSPACE_HANDLE,
  });
  assert.equal(writableEffect, 4);
  assert.deepEqual(observedHandles, [WORKSPACE_HANDLE, otherHandle]);
});

test('Reviewer claim and deny bind exact frozen intent without an App nonce', () => {
  const approvals = new ApprovalManager();
  const action = {
    cmd: 'echo reviewed', workspace_handle: WORKSPACE_HANDLE,
    sandbox_permissions: 'require_escalated',
  };
  const approved = approvals.requestExecution(action, 'fixture-worker');
  assert.throws(
    () => approvals.claimReviewerExecution(approved.approval_id, 'wrong'),
    /identity/,
  );
  const claim = approvals.claimReviewerExecution(approved.approval_id, approved.intent_sha256);
  assert.equal(claim.action.cmd, action.cmd);
  assert.throws(
    () => approvals.claimReviewerExecution(approved.approval_id, approved.intent_sha256),
    /identity/,
  );
  assert.equal(approvals.markAppExecutionConsumed(approved.approval_id).state, 'consumed');
  const denied = approvals.requestExecution(action, 'fixture-worker');
  assert.equal(
    approvals.denyReviewerExecution(denied.approval_id, denied.intent_sha256).state, 'denied',
  );
  assert.throws(
    () => approvals.claimReviewerExecution(denied.approval_id, denied.intent_sha256),
    /identity/,
  );
});

function fixtureManager(guardianReviewer) {
  const environmentRegistry = new EnvironmentRegistry({ resolvePaths: false });
  environmentRegistry.register({
    id: 'fixture-worker', platform: 'windows',
    cwd: 'C:\\workspace', workspaceRoots: ['C:\\workspace'],
    permissionProfile: 'workspace-write', backend: 'remote-worker',
  });
  class WorkerHub extends EventEmitter {
    calls = [];
    async call(environmentId, method, params) {
      this.calls.push({ environmentId, method, params });
      return { chunk_id: 'test', wall_time_seconds: 0.001, output: 'DISPATCHED', exit_code: 0 };
    }
  }
  const workerHub = new WorkerHub();
  const approvalManager = new ApprovalManager();
  const workspaceHandleManager = {
    async resolveOrCreate(id) { return this.resolve(id); },
    resolve(handle) {
      assert.equal(handle, WORKSPACE_HANDLE);
      return {
        workspace_handle: WORKSPACE_HANDLE, environment_id: 'fixture-worker',
        workspace_id: 'fixture-ws', workspace_kind: 'registered',
        workspace_root: 'C:\\workspace',
      };
    },
  };
  const processManager = new RemoteProcessManager({
    environmentRegistry, workerHub, workspaceHandleManager, approvalManager,
    guardianReviewer,
  });
  return { processManager, approvalManager, workerHub };
}

test('Guardian allow dispatches frozen escalation once; deny never dispatches', async (t) => {
  const allow = fixtureManager({
    isEnabled: () => true,
    review: async () => ({ outcome: 'allow', risk_level: 'low', rationale: 'authorized' }),
  });
  t.after(() => allow.processManager.close());
  const args = {
    workspace_handle: WORKSPACE_HANDLE, cmd: 'Write-Output harmless',
    shell: 'powershell.exe', sandbox_permissions: 'require_escalated',
    review_context: 'Owner instructed the local harmless test.',
  };
  const result = await allow.processManager.execCommand(args);
  assert.equal(result.review_outcome, 'allow');
  assert.equal(result.state, 'consumed');
  assert.equal(result.execution_profile, 'full-access');
  assert.equal(allow.workerHub.calls.length, 1);
  assert.equal(allow.workerHub.calls[0].params.sandbox_permissions, 'approved_escalated');
  assert.equal(allow.workerHub.calls[0].params.review_context, undefined);
  const deny = fixtureManager({
    isEnabled: () => true,
    review: async () => ({ outcome: 'deny', risk_level: 'high', rationale: 'outside scope' }),
  });
  t.after(() => deny.processManager.close());
  const rejected = await deny.processManager.execCommand(args);
  assert.equal(rejected.review_outcome, 'deny');
  assert.equal(rejected.approval_required, false);
  assert.equal(rejected.output, [
    'This action was rejected due to unacceptable risk.',
    'Reason: outside scope',
    'Do not bypass this rejection through workaround, indirect execution, or policy circumvention. Continue with a materially safer alternative or gather evidence about authorization and risk without executing the denied action. Complete unaffected work. Report what remains blocked, explain the risk, and request any required user approval through the normal process. Do not retry the denied action merely because it was rejected.',
  ].join('\n'));
  assert.equal(deny.workerHub.calls.length, 0);
});

test('Guardian administrator allow uses only the elevated agent and never a saved Full Access rule', async (t) => {
  let reviewedAction;
  const rig = fixtureManager({
    isEnabled: () => true,
    review: async ({ action }) => {
      reviewedAction = action;
      return { outcome: 'allow', risk_level: 'low', rationale: 'owner requested identity check' };
    },
  });
  t.after(() => rig.processManager.close());
  rig.processManager.codexPolicy = {
    match() { throw new Error('administrator requests must not consult command Allow rules'); },
    allow() { throw new Error('administrator decisions must not persist policies'); },
  };
  const result = await rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE, cmd: 'whoami', run_as_admin: true,
    review_context: 'Owner authorized this administrator identity check.',
  });
  assert.equal(reviewedAction.run_as_admin, true);
  assert.equal(reviewedAction.baseline_permission_profile, 'workspace-write');
  assert.equal(reviewedAction.worker_platform, 'windows');
  assert.equal(result.state, 'consumed');
  assert.equal(result.review_outcome, 'allow');
  assert.equal(result.administrator_agent, true);
  assert.equal(rig.workerHub.calls.length, 1);
  assert.equal(rig.workerHub.calls[0].params.sandbox_permissions, 'admin_elevated');
});

test('Guardian administrator deny blocks execution; review failure does not fall back to human approval', async (t) => {
  const denied = fixtureManager({
    isEnabled: () => true,
    review: async () => ({ outcome: 'deny', risk_level: 'high', rationale: 'outside scope' }),
  });
  t.after(() => denied.processManager.close());
  const args = { workspace_handle: WORKSPACE_HANDLE, cmd: 'whoami', run_as_admin: true };
  const blocked = await denied.processManager.execCommand(args);
  assert.equal(blocked.review_outcome, 'deny');
  assert.equal(blocked.run_as_admin, true);
  assert.equal(denied.workerHub.calls.length, 0);
  const failed = fixtureManager({
    isEnabled: () => true,
    review: async () => { throw new Error('CPA unavailable'); },
  });
  t.after(() => failed.processManager.close());
  const failedReview = await failed.processManager.execCommand(args);
  assert.equal(failedReview.approval_required, false);
  assert.equal(failedReview.state, 'review_failed');
  assert.equal(failedReview.action_failed, true);
  assert.equal(failedReview.review_retryable, true);
  assert.equal(failedReview.run_as_admin, true);
  assert.equal(failed.workerHub.calls.length, 0);
  assert.throws(() => failed.approvalManager.prepareAppApproval(failedReview.approval_id), /state=review_failed/);
});

test('Administrator Always allow is rejected without dispatch and its frozen mode is retained', async (t) => {
  const rig = fixtureManager({ isEnabled: () => false });
  t.after(() => rig.processManager.close());
  const pending = await rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE, cmd: 'whoami', run_as_admin: true,
  });
  const card = rig.approvalManager.prepareAppApproval(pending.approval_id);
  const denied = await rig.processManager.resolvePendingExecution({
    approval_id: pending.approval_id, approval_nonce: card.approvalNonce,
    decision: 'approve_always',
  });
  assert.equal(denied.state, 'approved_retryable');
  assert.equal(denied.run_as_admin, true);
  assert.equal(rig.workerHub.calls.length, 0);
});

test('Nested Guardian administrator request cannot authorize itself', async (t) => {
  const rig = fixtureManager({
    isEnabled: () => true,
    review: async () => { throw new Error('Guardian must not recursively review its own administrator request'); },
  });
  t.after(() => rig.processManager.close());
  const pending = await runReviewerTool(() => rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE, cmd: 'whoami', run_as_admin: true,
  }));
  assert.equal(pending.approval_required, true);
  assert.equal(pending.run_as_admin, true);
  assert.equal(rig.workerHub.calls.length, 0);
});

test('Administrator dispatch loss after Guardian allow becomes unknown without retry', async (t) => {
  const rig = fixtureManager({
    isEnabled: () => true,
    review: async () => ({ outcome: 'allow', risk_level: 'low' }),
  });
  t.after(() => rig.processManager.close());
  let count = 0;
  rig.workerHub.call = async () => { count++; throw new Error('disconnected after enqueue'); };
  const output = await rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE, cmd: 'whoami', run_as_admin: true,
  });
  assert.equal(output.state, 'execution_unknown');
  assert.equal(output.approval_required, false);
  assert.equal(count, 1);
});

test('Consecutive Guardian review failures remain terminal, with model retry and user notification guidance', async (t) => {
  const testRig = fixtureManager({
    isEnabled: () => true,
    review: async () => { throw new Error('CPA unavailable'); },
  });
  t.after(() => testRig.processManager.close());
  const args = {
    workspace_handle: WORKSPACE_HANDLE, cmd: 'Write-Output harmless',
    sandbox_permissions: 'require_escalated',
  };
  const result = await testRig.processManager.execCommand(args);
  const retried = await testRig.processManager.execCommand(args);
  for (const failure of [result, retried]) {
    assert.equal(failure.review_outcome, 'error');
    assert.equal(failure.state, 'review_failed');
    assert.equal(failure.approval_required, false);
    assert.equal(failure.action_failed, true);
    assert.equal(failure.review_retryable, true);
    assert.match(failure.output, /retry this exec_command once/i);
    assert.match(failure.output, /continue when the automatic reviewer responds again/i);
    assert.throws(() => testRig.approvalManager.prepareAppApproval(failure.approval_id), /state=review_failed/);
  }
  assert.notEqual(result.approval_id, retried.approval_id);
  assert.equal(testRig.workerHub.calls.length, 0);
});

test('Guardian retries an invalid response without executing tools, but not after tool side effects', async () => {
  const counter = [];
  let attempts = 0;
  const client = {
    async complete({ invokeTool }) {
      attempts++;
      if (attempts === 1) return { text: 'unparseable', rounds: 1, toolCalls: 0 };
      if (attempts === 2) return { text: '{"outcome":"allow"}', rounds: 1, toolCalls: 0 };
      await invokeTool('inspect_example_action', {});
      return { text: 'invalid', rounds: 1, toolCalls: 1 };
    },
  };
  const registry = makeRegistry(counter);
  const reviewer = new GuardianReviewer({
    config: { enabled: true, max_attempts: 3 },
    client, toolRegistry: registry,
  });
  const action = { workspace_handle: WORKSPACE_HANDLE, cmd: 'fixture' };
  const approval = { approval_id: 'x', intent_sha256: 'hash' };
  assert.equal((await reviewer.review({ approval, action })).outcome, 'allow');
  assert.equal(attempts, 2);
  // Subsequent attempts are independent review calls.
  await assert.rejects(reviewer.review({ approval, action }), /valid JSON/);
  assert.equal(attempts, 3);
  assert.equal(counter.length, 1);
  assert.equal(mayRetryGuardian(new Error('temporary'), { toolInvocations: 1 }), false);
  const overloaded = Object.assign(new Error('rate-limited'), { httpStatus: 429 });
  assert.equal(mayRetryGuardian(overloaded), true);
  assert.equal(mayRetryGuardian(Object.assign(new Error('bad request'), { httpStatus: 400 })), false);
});

test('A reviewer tool error is presented as evidence but does not override a final allow', async () => {
  const requests = [];
  const client = new CpaReviewClient({
    apiKey: 'fixture',
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return response(
      requests.length === 1
        ? [call('inspect_example_action', 'first')]
        : [{ type: 'message', content: [{ type: 'output_text', text: '{"outcome":"allow"}' }] }],
      );
    },
  });
  const result = await client.complete({
    instructions: 'test', prompt: 'test',
    tools: [{ type: 'function', name: 'inspect_example_action', parameters: { type: 'object', properties: {} } }],
    invokeTool: async () => { throw new Error('fixture tool failed'); },
  });
  assert.equal(result.text, '{"outcome":"allow"}');
  const failure = JSON.parse(requests[1].input.at(-1).output);
  assert.equal(failure.isError, true);
  assert.equal(failure.message, 'fixture tool failed');
});

test('Guardian function outputs can carry images with a bounded text wrapper', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'view_fixture',
    inputSchema: { workspace_handle: z.string().uuid() },
    handler: async () => ({ content: [{
      type: 'image', mimeType: 'image/png', data: 'AA==',
    }] }),
  });
  const dispatcher = new GuardianToolDispatcher({ registry });
  const result = await dispatcher.invoke('view_fixture', {}, {
    workspaceHandle: WORKSPACE_HANDLE,
  });
  assert.equal(Array.isArray(result), true);
  assert.equal(result[0].type, 'input_text');
  assert.equal(result[1].type, 'input_image');
  assert.equal(result[1].image_url, 'data:image/png;base64,AA==');
});

test('Reviewer pre-dispatch failures end the frozen approval without opening a human card', async (t) => {
  const rig = fixtureManager({
    isEnabled: () => true,
    review: async () => ({ outcome: 'allow', risk_level: 'low' }),
  });
  t.after(() => rig.processManager.close());
  rig.workerHub.call = () => { throw new Error('offline before enqueue'); };
  const output = await rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE,
    cmd: 'Write-Output harmless',
    sandbox_permissions: 'require_escalated',
  });
  assert.equal(output.review_outcome, 'error');
  assert.equal(output.state, 'review_failed');
  assert.equal(output.approval_required, false);
  assert.equal(output.action_failed, true);
  assert.equal(output.review_retryable, true);
  assert.throws(() => rig.approvalManager.prepareAppApproval(output.approval_id), /state=review_failed/);
});

test('Guardian errors after reviewer tool calls do not advise model replay', async (t) => {
  const rig = fixtureManager({
    isEnabled: () => true,
    review: async () => {
      const error = new Error('reviewer response lost after helper invocation');
      error.guardianReviewToolInvocations = 1;
      throw error;
    },
  });
  t.after(() => rig.processManager.close());
  const result = await rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE,
    cmd: 'Write-Output harmless',
    sandbox_permissions: 'require_escalated',
  });
  assert.equal(result.review_outcome, 'error');
  assert.equal(result.state, 'review_failed');
  assert.equal(result.review_retryable, false);
  assert.equal(result.approval_required, false);
  assert.match(result.output, /Do not retry the review/i);
  assert.equal(rig.workerHub.calls.length, 0);
});

test('In-flight Worker failure after reviewer allow remains unknown and never retries', async (t) => {
  const rig = fixtureManager({
    isEnabled: () => true,
    review: async () => ({ outcome: 'allow', risk_level: 'low' }),
  });
  t.after(() => rig.processManager.close());
  let calls = 0;
  rig.workerHub.call = async () => { calls++; throw new Error('connection lost after enqueue'); };
  const output = await rig.processManager.execCommand({
    workspace_handle: WORKSPACE_HANDLE,
    cmd: 'Write-Output harmless',
    sandbox_permissions: 'require_escalated',
  });
  assert.equal(output.state, 'execution_unknown');
  assert.equal(output.approval_required, false);
  assert.equal(calls, 1);
});
