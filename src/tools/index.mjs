import { registerCoreTools } from './core-tools.mjs';
import { registerSpecializedTools } from './specialized-tools.mjs';
import { registerPlanTools } from './plan-tools.mjs';
import { registerRestartTools } from './restart-tools.mjs';
import { ToolRegistry } from './tool-registry.mjs';

export function createToolRegistry(runtime) {
  const registry = registerCoreTools(new ToolRegistry(), runtime);
  registry.register({
    name: 'get_global_rules',
    description: '读取当前 CCM 全局规则。首次使用 CCM 前调用，无需工作区或参数。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async () => ({
      content: [{ type: 'text', text: runtime.globalRules.read().text }],
    }),
  });
  registerPlanTools(registry, runtime);
  registerRestartTools(registry, runtime);
  registerSpecializedTools(registry, runtime);
  return { registry };
}
