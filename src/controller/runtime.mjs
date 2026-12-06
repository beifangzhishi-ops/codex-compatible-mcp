import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvironmentRegistry } from '../runtime/environment-registry.mjs';
import { RemoteProcessManager } from '../runtime/remote-process-manager.mjs';
import { RemoteFileService } from '../runtime/filesystem/remote-file-service.mjs';
import { WorkerHub } from './worker-hub.mjs';
import { ApprovalManager } from './approval-manager.mjs';
import { WorkspaceHandleManager } from './workspace-handle-manager.mjs';
import { FileTransferStore } from './file-transfer-store.mjs';
import { requireHttpsIdentity } from '../../ccm-sidecar/config.mjs';
import { DEFAULT_CCM_CONFIG_FILE, readCcmSection } from '../runtime/ccm-config.mjs';
import { PlanManager } from './plan-manager.mjs';
import { createAuditLogger } from './audit-log.mjs';
import { CodexExecPolicy } from './codex-execpolicy.mjs';
import { TrustedPackageScriptStore } from './trusted-package-script-store.mjs';
import { defaultControllerStateFile } from './controller-state.mjs';
import { WorkerQuarantinePolicy } from './worker-quarantine-policy.mjs';
import { ControlledRestart } from './controlled-restart.mjs';
import { TransferTaskManager } from './transfer-task-manager.mjs';
import { ApprovalReceiptStore } from './approval-receipt-store.mjs';
import { VerificationInputManager } from './verification-input-manager.mjs';
import { WebFullAccess } from './web-full-access.mjs';
import { GuardianReviewer } from './guardian-reviewer.mjs';
import { GlobalRules } from './global-rules.mjs';
import { ThreadStore } from './thread-store.mjs';

const installRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

export function createControllerRuntime(options = {}) {
  const globalRules = options.globalRules || new GlobalRules({ stateFile: options.globalRulesStateFile });
  const audit = options.auditLogger || createAuditLogger({
    file: options.auditLogFile,
  });
  const environmentRegistry = options.environmentRegistry ||
    new EnvironmentRegistry({
      defaultEnvironmentId: options.defaultEnvironmentId || null,
      resolvePaths: false,
    });
  const workerQuarantinePolicy = options.workerQuarantinePolicy ||
    new WorkerQuarantinePolicy({
      file: options.workerQuarantinePolicyFile ||
        DEFAULT_CCM_CONFIG_FILE,
      pollIntervalMs: options.workerQuarantinePolicyPollIntervalMs,
      log: options.workerQuarantinePolicyLog,
    });
  const workerHub = options.workerHub || new WorkerHub({
    environmentRegistry,
    host: options.workerHost,
    port: options.workerPort,
    takeoverToken: options.workerTakeoverToken,
    quarantinePolicy: workerQuarantinePolicy,
  });
  const approvalReceiptStore = options.approvalReceiptStore || new ApprovalReceiptStore({
    stateFile: options.approvalReceiptStateFile || defaultControllerStateFile('approval-receipts.json'),
  });
  const approvalManager = options.approvalManager || new ApprovalManager({
    audit,
    ttlMs: process.env.CCM_APPROVAL_TTL_MS,
    receiptStore: approvalReceiptStore,
  });
  const webFullAccess = options.webFullAccess || new WebFullAccess({ audit });
  const codexPolicy = options.codexPolicy || new CodexExecPolicy({
    stateFile: options.codexPolicyStateFile ||
      defaultControllerStateFile('rules/default.rules'),
    audit,
  });
  const trustedPackageScriptStore = options.trustedPackageScriptStore ||
    new TrustedPackageScriptStore({
      stateFile: options.trustedPackageScriptStateFile ||
        defaultControllerStateFile('trusted-package-scripts.json'),
      audit,
    });
  const threadStore = options.workspaceHandleManager?.threadStore || options.threadStore || new ThreadStore({
    stateDir: options.threadStateDir || (options.workspaceHandleStateFile && path.join(path.dirname(options.workspaceHandleStateFile), 'threads')),
  });
  const workspaceHandleManager = options.workspaceHandleManager ||
    new WorkspaceHandleManager({
      environmentRegistry,
      workerHub,
      stateFile: options.workspaceHandleStateFile,
      threadStore,
      audit,
    });
  const guardianReviewer = options.guardianReviewer || new GuardianReviewer({ audit });
  const processManager = options.processManager || new RemoteProcessManager({
    environmentRegistry,
    workerHub,
    approvalManager,
    approvalReceiptStore,
    workspaceHandleManager,
    codexPolicy,
    trustedPackageScriptStore,
    audit,
    webFullAccess,
    guardianReviewer,
  });
  const verificationInputManager = options.verificationInputManager ||
    new VerificationInputManager({ processManager });
  const fileService = options.fileService || new RemoteFileService({
    environmentRegistry,
    workerHub,
    workspaceHandleManager,
    webFullAccess,
  });
  const transferTaskManager = options.transferTaskManager || new TransferTaskManager({
    workspaceHandleManager,
    workerHub,
    stateFile: options.transferTaskStateFile ||
      defaultControllerStateFile('transfer-tasks.json'),
  });
  const fileTransferStore = options.fileTransferStore || new FileTransferStore({
    stateDir: options.fileTransferStateDir ||
      path.join(installRoot, '.state', 'file-transfers'),
  });
  const fileDownloadOrigin = options.fileDownloadOrigin || (() => {
    const values = readCcmSection('controller').env;
    return requireHttpsIdentity('CCM_PUBLISH_ORIGIN', values.CCM_PUBLISH_ORIGIN, '');
  });
  const planManager = options.planManager || new PlanManager({
    stateDir: options.planStateDir || path.join(installRoot, '.state', 'plans'),
  });
  const controlledRestart = options.controlledRestart || new ControlledRestart({
    environmentRegistry,
    workerHub,
    controllerEnvironmentId: options.defaultEnvironmentId || null,
    requestControllerRestart: options.requestControllerRestart,
    armWorkerRestart: options.armWorkerRestart,
    policyFile: options.restartPolicyFile,
  });

  return {
    threadStore,
    globalRules,
    environmentRegistry,
    workerHub,
    approvalManager,
    guardianReviewer,
    webFullAccess,
    codexPolicy,
    trustedPackageScriptStore,
    audit,
    workspaceHandleManager,
    processManager,
    verificationInputManager,
    fileService,
    transferTaskManager,
    fileTransferStore,
    fileDownloadOrigin,
    planManager,
    controlledRestart,
    async start() {
      workerQuarantinePolicy.start();
      try {
        await workerHub.start();
      } catch (error) {
        workerQuarantinePolicy.close();
        throw error;
      }
    },
    async close() {
      try {
        verificationInputManager.close();
        await transferTaskManager.close();
        await processManager.close();
        fileTransferStore.close();
        trustedPackageScriptStore?.close?.();
        await planManager?.close();
        workspaceHandleManager.close();
        await workerHub.close();
      } finally {
        workerQuarantinePolicy.close();
        guardianReviewer.close?.();
      }
    },
  };
}
