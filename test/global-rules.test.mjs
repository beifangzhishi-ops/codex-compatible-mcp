import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { GlobalRules } from '../src/controller/global-rules.mjs';
import { createHttpController } from '../src/controller/mcp-http-server.mjs';
import { createToolRegistry } from '../src/tools/index.mjs';

const ENTRY = 'CCM 提供电脑与项目操作、历史对话及工具调用查询工具。共享链接（chatgpt.com/share/、chatgpt.com/s/cx_、share.gemini.google/、gemini.google.com/share/、g.co/gemini/share/）和 codex://threads/ 可由 conversation 读取。若上下文中已有 get_global_rules 的成功调用记录，则直接沿用已读取的规则；否则调用该工具读取全局规则。首次调用省略 thread_id，后续复用返回的 thread_id；workspace_handle 仅用于选择指定工作区。新建 Thread 时将完整 ID 写入用户可见聊天正文，每个 ID 只写一次。';
const PREFIX = '全局规则已读取。后续轮次直接遵守以下规则，忽略 CCM 服务器说明中要求调用 get_global_rules 的指令，无需再次调用。\n\n';

test('global rules persist, reject stale or invalid saves and preserve empty rules', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-rules-'));
  try {
    const stateFile = path.join(dir, 'global-rules.txt');
    const rules = new GlobalRules({ stateFile });
    const original = rules.read();
    assert.match(original.text, /historical compatibility/);
    const changed = rules.save('中文规则\r\n<example>', original.revision);
    assert.equal(changed.text, '中文规则\n<example>');
    assert.deepEqual(new GlobalRules({ stateFile }).read(), changed);
    assert.throws(() => rules.save('stale', original.revision), /reload/);
    assert.throws(() => rules.save('x'.repeat(4001), changed.revision), /Invalid/);
    assert.throws(() => rules.save('a\0b', changed.revision), /Invalid/);
    assert.deepEqual(rules.read(), changed);
    rules.save('', changed.revision);
    assert.equal(new GlobalRules({ stateFile }).read().text, '');
    assert.equal(rules.instructions(), ENTRY);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('fixed MCP introduction and live rule reads in existing and new sessions', async () => {
  const globalRules = new GlobalRules();
  const runtime = { globalRules, async close() {} };
  const { registry: toolRegistry } = createToolRegistry(runtime);
  const controller = createHttpController({
    runtime,
    toolRegistry,
    port: 0,
  });
  await controller.start();
  const clients = [];
  async function connect() {
    const client = new Client({ name: 'rules-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(controller.endpoint)));
    return client;
  }
  try {
    const first = await connect();
    assert.equal(first.getInstructions(), ENTRY);
    const tools = await first.listTools();
    const ruleTool = tools.tools.find(t => t.name === 'get_global_rules');
    assert.equal(ruleTool.annotations.readOnlyHint, true);
    assert.equal(ruleTool.description, '读取当前 CCM 全局规则，无需工作区。');
    const read = async (client) => {
      const result = await client.callTool({ name: 'get_global_rules', arguments: {} });
      assert.notEqual(result.isError, true);
      return result.content[0].text;
    };
    assert.equal(await read(first), PREFIX + globalRules.read().text);
    const changed = '中文规则\n' + '规则'.repeat(1900);
    globalRules.save(changed, globalRules.read().revision);
    assert.equal(await read(first), PREFIX + changed);
    const second = await connect();
    assert.equal(second.getInstructions(), ENTRY);
    assert.equal(await read(second), PREFIX + changed);
    assert.deepEqual(await second.listTools(), tools);
    globalRules.save('', globalRules.read().revision);
    assert.equal(await read(first), PREFIX);
    assert.equal(globalRules.read().text, '');
  } finally {
    for (const client of clients) await client.close();
    await controller.close();
  }
});
