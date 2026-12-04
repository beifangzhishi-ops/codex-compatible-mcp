import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NativeEnvironmentExecutor } from '../src/runtime/executors/native-executor.mjs';
import { fileURLToPath } from 'node:url';

const exampleConfig = fileURLToPath(new URL('../ccm.config.example.json', import.meta.url));
function writeWorkerConfig(file, child_env = {}) {
  const content = JSON.parse(fs.readFileSync(exampleConfig, 'utf8'));
  content.worker.child_env = child_env;
  fs.writeFileSync(file, JSON.stringify(content));
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdinWrites = [];
  child.stdin = { writable: true, write(chars) { child.stdinWrites.push(chars); } };
  child.kill = () => {};
  return child;
}

function createHarness({ workerEnvPath = exampleConfig, commandEnvironment = (env) => ({ ...env }),
  shellEnvironmentPolicy = {}, invocation } = {}) {
  const spawned = [];
  let mode = 'proxy';
  const executor = new NativeEnvironmentExecutor({
    sandboxBackend: {
      buildInvocation() {
        return invocation?.() || { file: 'pwsh.exe', args: ['-Command', 'echo ok'], sandboxed: true };
      },
    },
    childProxyPolicy: { getMode: () => mode },
    baseEnv: {
      CCM_PROXY: 'http://127.0.0.1:7890',
      PATH: 'test-path',
    },
    commandEnvironment,
    shellEnvironmentPolicy,
    ptyProxyPath: 'ccm-pty-proxy.exe',
    workerEnvPath,
    fileExists: () => true,
    spawnProcess(file, args, options) {
      const child = fakeChild();
      if (options.stdio[0] === 'ignore') child.stdin = null;
      spawned.push({ file, args, options, child });
      return child;
    },
  });
  const start = (tty = false) => executor.startProcess({
    environment: { platform: 'win32' },
    command: 'echo ok',
    cwd: 'C:\\work',
    shell: { path: 'pwsh.exe' },
    permissionProfile: 'workspace-write',
    tty,
    onData() {},
    onExit() {},
  });
  return {
    spawned,
    start,
    setMode(next) { mode = next; },
  };
}

test('native executor applies proxy/direct mode to each newly spawned process', () => {
  const harness = createHarness();

  harness.start(false);
  assert.equal(harness.spawned[0].options.env.HTTP_PROXY, 'http://127.0.0.1:7890');

  harness.setMode('direct');
  harness.start(false);
  assert.equal('CCM_PROXY' in harness.spawned[1].options.env, false);
  assert.equal('HTTP_PROXY' in harness.spawned[1].options.env, false);

  harness.setMode('proxy');
  harness.start(true);
  assert.equal(harness.spawned[2].options.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(harness.spawned[2].file, 'ccm-pty-proxy.exe');
});

test('non-PTY stdin uses the null device and PTY stdin stays writable', () => {
  const harness = createHarness();
  const plain = harness.start(false);
  assert.deepEqual(harness.spawned[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(plain.stdinWritable, false);
  const tty = harness.start(true);
  assert.deepEqual(harness.spawned[1].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(tty.stdinWritable, true);
  tty.write('input');
  assert.deepEqual(harness.spawned[1].child.stdinWrites, ['input']);
});

test('native executor reads machine-local CURL_CA_BUNDLE for each pipe and PTY child', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccm-child-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'ccm.config.json');
  const bundle = path.join(dir, 'ca-bundle.crt');
  fs.writeFileSync(bundle, 'test certificate');
  const harness = createHarness({ workerEnvPath: config });

  writeWorkerConfig(config);
  harness.start();
  assert.equal('CURL_CA_BUNDLE' in harness.spawned[0].options.env, false);

  writeWorkerConfig(config, { CURL_CA_BUNDLE: bundle });
  harness.start();
  harness.start(true);
  assert.equal(harness.spawned[1].options.env.CURL_CA_BUNDLE, bundle);
  assert.equal(harness.spawned[2].options.env.CURL_CA_BUNDLE, bundle);

  assert.equal('CCM_ENVIRONMENT_ID' in harness.spawned[1].options.env, false);
  writeWorkerConfig(config, { SSL_CERT_FILE: 'C:/invalid.pem' });
  assert.throws(() => harness.start(), /Only CURL_CA_BUNDLE/);
  writeWorkerConfig(config, { CURL_CA_BUNDLE: 'C:/missing-bundle.crt' });
  assert.throws(() => harness.start(), /file not found/);

  fs.rmSync(config);
  assert.throws(() => harness.start(), /ENOENT/);
});

test('native executor refreshes command environment for both pipe and PTY', () => {
  let latestPath = 'first-path';
  const harness = createHarness({
    commandEnvironment: (baseEnv) => ({ ...baseEnv, Path: latestPath }),
  });
  harness.start(false);
  assert.equal(harness.spawned[0].options.env.Path, 'first-path');
  assert.equal(harness.spawned[0].options.env.CCM_PROXY, 'http://127.0.0.1:7890');
  latestPath = 'second-path';
  harness.start(true);
  assert.equal(harness.spawned[1].options.env.Path, 'second-path');
  assert.equal(harness.spawned[1].options.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
});

test('Codex shell policy controls inherited and overridden environment for pipe and PTY', () => {
  const harness = createHarness({
    shellEnvironmentPolicy: {
      inherit: 'none',
      set: { TEXMFHOME: 'C:\\fonts', CODEX_GUARDIAN_DECISIONS_API_KEY: 'synthetic' },
    },
  });
  harness.start(false);
  harness.start(true);
  for (const { options } of harness.spawned) {
    assert.deepEqual(options.env, {
      TEXMFHOME: 'C:\\fonts',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    });
  }
});

test('Codex shell policy set wins over inherited, proxied and Worker CA values', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccm-codex-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'ccm.config.json');
  const bundle = path.join(dir, 'ca-bundle.crt');
  fs.writeFileSync(bundle, 'test certificate');
  writeWorkerConfig(config, { CURL_CA_BUNDLE: bundle });
  const harness = createHarness({
    workerEnvPath: config,
    shellEnvironmentPolicy: {
      set: { CURL_CA_BUNDLE: 'C:\\codex-ca.crt', HTTP_PROXY: 'http://codex-proxy' },
    },
  });
  harness.start();
  assert.equal(harness.spawned[0].options.env.CURL_CA_BUNDLE, 'C:\\codex-ca.crt');
  assert.equal(harness.spawned[0].options.env.HTTP_PROXY, 'http://codex-proxy');
  assert.equal(harness.spawned[0].options.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
});
