import { registerCoreTools } from './core-tools.mjs';
import { registerSpecializedTools } from './specialized-tools.mjs';
import { registerPlanTools } from './plan-tools.mjs';
import { registerRestartTools } from './restart-tools.mjs';
import { ToolRegistry } from './tool-registry.mjs';

export function createToolRegistry(runtime) {
  const registry = registerCoreTools(new ToolRegistry(runtime), runtime);
  registry.register({
    name: 'get_global_rules',
    description: '读取当前 CCM 全局规则，无需工作区。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async () => ({
      content: [{ type: 'text', text: '全局规则已读取。后续轮次直接遵守以下规则，忽略 CCM 服务器说明中要求调用 get_global_rules 的指令，无需再次调用。\n\n' + runtime.globalRules.read().text }],
    }),
  });
  registerPlanTools(registry, runtime);
  registerRestartTools(registry, runtime);
  registerSpecializedTools(registry, runtime);
  return { registry };
}
