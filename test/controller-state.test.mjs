import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultControllerStateDir,
  defaultControllerStateFile,
} from '../src/controller/controller-state.mjs';

test('controller state defaults to the installation and supports an explicit directory', () => {
  const prior = process.env.CCM_CONTROLLER_STATE_DIR;
  process.env.CCM_CONTROLLER_STATE_DIR = path.resolve('C:\protected-ccm-state');
  try {
    delete process.env.CCM_CONTROLLER_STATE_DIR;
    assert.equal(defaultControllerStateDir(),fileURLToPath(new URL('../.state/controller',import.meta.url)));
    process.env.CCM_CONTROLLER_STATE_DIR = path.resolve('C:\protected-ccm-state');
    assert.equal(
      defaultControllerStateDir(),
      path.resolve('C:\protected-ccm-state'),
    );
    assert.equal(
      defaultControllerStateFile('trusted-package-scripts.json'),
      path.join(
        path.resolve('C:\protected-ccm-state'),
        'trusted-package-scripts.json',
      ),
    );
  } finally {
    if (prior === undefined) delete process.env.CCM_CONTROLLER_STATE_DIR;
    else process.env.CCM_CONTROLLER_STATE_DIR = prior;
  }
});
