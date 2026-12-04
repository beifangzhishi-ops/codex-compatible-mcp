import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectManagementServer } from './controller/project-management-web.mjs';
import { createOAuthOwner } from './controller/oauth-owner.mjs';
import { createControllerRuntime } from './controller/runtime.mjs';
import { defaultControllerStateFile } from './controller/controller-state.mjs';
import { createHttpController } from './controller/mcp-http-server.mjs';
import { LocalWorkerSupervisor } from './controller/local-worker-supervisor.mjs';
import { createToolRegistry } from './tools/index.mjs';
import { supervisorOwnsProcess } from './worker/supervisor-ownership.mjs';
import { applyCcmBootstrapEnv } from './runtime/ccm-config.mjs';

const installRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
applyCcmBootstrapEnv('controller');
const localEnvironmentId = process.env.CCM_ENVIRONMENT_ID || os.hostname();
const localWorkerTakeoverToken = randomUUID();
let restartQueued = false;
function requestControllerRestart() {
  // The Supervisor tracks start-public.mjs, which is this Controller's parent.
  if (!supervisorOwnsProcess(path.join(installRoot, '.state', 'ccm-public.pid'), process.ppid)) {
    throw new Error('CCM Controller restart requires a running Supervisor.');
  }
  if (restartQueued) throw new Error('CCM Controller restart is already queued.');
  restartQueued = true;
  setTimeout(() => shutdown(), 1500).unref();
}
const runtime = createControllerRuntime({
  globalRulesStateFile: defaultControllerStateFile('global-rules.txt'),
  threadStateDir: defaultControllerStateFile('threads'),
  defaultEnvironmentId: localEnvironmentId,
  requestControllerRestart,
  armWorkerRestart: (environmentId) => {
    if (environmentId === localEnvironmentId) localWorkerSupervisor?.armRestartDeadline();
  },
  workerTakeoverToken: localWorkerTakeoverToken,
  workspaceHandleStateFile:
    process.env.CCM_WORKSPACE_HANDLE_FILE ||
    path.join(installRoot, '.state', 'workspace-handles.json'),
  planStateDir: path.join(installRoot, '.state', 'plans'),
});
await runtime.start();

let localWorkerSupervisor = null;
const spawnLocalWorker = process.env.CCM_SPAWN_LOCAL_WORKER !== '0';
if (spawnLocalWorker) {
  const agentPath = fileURLToPath(new URL('./worker/agent.mjs', import.meta.url));
  const logPath = fileURLToPath(
    new URL('../logs/ccm-local-worker.log', import.meta.url),
  );
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const appendLog = (message) => {
    fs.appendFileSync(
      logPath,
      '[' + new Date().toISOString() + '] ' + message + '\n',
      'utf8',
    );
  };
  localWorkerSupervisor = new LocalWorkerSupervisor({
    workerHub: runtime.workerHub,
    environmentId: localEnvironmentId,
    agentPath,
    takeoverToken: localWorkerTakeoverToken,
    log: appendLog,
    onOutput: (stream, chunk) => {
      const text = String(chunk);
      fs.appendFileSync(
        logPath,
        '[' + new Date().toISOString() + '] [' + stream + '] ' + text,
        'utf8',
      );
      if (stream === 'stderr') process.stderr.write(chunk);
      else process.stdout.write(chunk);
    },
  });
  try {
    await localWorkerSupervisor.start();
  } catch (error) {
    await localWorkerSupervisor.stop().catch(() => {});
    await runtime.close();
    throw error;
  }
}

const { registry: toolRegistry } = createToolRegistry(runtime);
runtime.guardianReviewer?.attachToolRegistry(toolRegistry);
const controller = createHttpController({
  toolRegistry,
  runtime,
  healthProvider: () => {
    const localWorker = localWorkerSupervisor?.status() || {
      enabled: false,
      state: 'disabled',
    };
    return {
      status:
        localWorker.enabled && localWorker.state !== 'connected'
          ? 'degraded'
          : 'ok',
      local_worker: localWorker,
    };
  },
});
await controller.start();
const projectPort = 4193;
const publicOrigin = process.env.CCM_RESOURCE ? 'https://' + new URL(process.env.CCM_RESOURCE).hostname + ':' + projectPort : undefined;
const projectServer = createProjectManagementServer(runtime, { publicOrigin, port: projectPort, oauthOwner: process.env.CCM_RESOURCE ? createOAuthOwner(installRoot) : null });
await new Promise((resolve, reject) => { projectServer.once('error', reject); projectServer.listen(projectPort, '127.0.0.1', resolve); });
console.log('CCM project management: http://127.0.0.1:' + projectPort);

console.log('CCM listening at ' + controller.endpoint);
console.log(
  'CCM WorkerHub listening at ' +
  runtime.workerHub.host + ':' + runtime.workerHub.address.port,
);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await localWorkerSupervisor?.stop().catch(() => {});
  await new Promise(resolve => projectServer.close(resolve));
  await controller.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
