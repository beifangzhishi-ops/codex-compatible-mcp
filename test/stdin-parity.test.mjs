import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/runtime/index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const hasRg = spawnSync('rg', ['--version'], { stdio: 'ignore' }).status === 0;

for (const permissionProfile of ['workspace-write', 'full-access']) {
  test(`rg without an explicit path exits in ${permissionProfile} non-PTY mode`, {
    skip: process.platform !== 'win32' || !hasRg,
  }, async () => {
    const runtime = createRuntime({ environment: { id: 'stdin-parity', cwd: root, permissionProfile } });
    try {
      const result = await runtime.processManager.execCommand({
        cmd: "rg -n -F 'Repository Instructions' -g AGENTS.md",
        yield_time_ms: 5000,
      });
      assert.equal(result.session_id, undefined, 'rg must not wait for stdin');
      assert.equal(result.exit_code, 0, result.output);
      assert.match(result.output, /AGENTS\.md:1:# Repository Instructions/);
      const pipeline = await runtime.processManager.execCommand({
        cmd: "Write-Output 'pipeline-marker' | rg -F 'pipeline-marker'",
        yield_time_ms: 5000,
      });
      assert.equal(pipeline.exit_code, 0, pipeline.output);
      assert.match(pipeline.output, /pipeline-marker/);
    } finally {
      runtime.close();
    }
  });
}
