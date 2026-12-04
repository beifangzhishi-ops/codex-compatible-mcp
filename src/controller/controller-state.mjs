import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function defaultControllerStateDir() {
  if (process.env.CCM_CONTROLLER_STATE_DIR) {
    return path.resolve(process.env.CCM_CONTROLLER_STATE_DIR);
  }
  return fileURLToPath(new URL('../../.state/controller', import.meta.url));
}

export function defaultControllerStateFile(name) {
  return path.join(defaultControllerStateDir(), name);
}
