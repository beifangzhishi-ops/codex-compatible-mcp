import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const MAX_GLOBAL_RULES_LENGTH = 4000;
const identity = 'CCM 提供电脑与项目操作、历史对话及工具调用查询工具。共享链接（chatgpt.com/share/、chatgpt.com/s/cx_、share.gemini.google/、gemini.google.com/share/、g.co/gemini/share/）和 codex://threads/ 可由 conversation 读取。若上下文中已有 get_global_rules 的成功调用记录，则直接沿用已读取的规则；否则调用该工具读取全局规则。首次调用省略 thread_id，后续复用返回的 thread_id；workspace_handle 仅用于选择指定工作区。新建 Thread 时将完整 ID 写入用户可见聊天正文，每个 ID 只写一次。';
const defaults = fs.readFileSync(new URL('./default-global-rules.txt', import.meta.url), 'utf8').trim();

function normalize(value) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > MAX_GLOBAL_RULES_LENGTH) {
    throw new Error('Invalid global rules (maximum 4000 characters, no NUL).');
  }
  return value.replace(/\r\n?/g, '\n').trim();
}

export class GlobalRules {
  constructor({ stateFile = null } = {}) {
    this.stateFile = stateFile;
    this.value = defaults;
    if (stateFile) {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      try {
        fs.writeFileSync(stateFile, defaults, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }

  read() {
    const text = this.stateFile ? normalize(fs.readFileSync(this.stateFile, 'utf8')) : this.value;
    return { text, revision: createHash('sha256').update(text).digest('hex') };
  }

  instructions() {
    return identity;
  }

  save(value, revision) {
    const text = normalize(value);
    if (this.read().revision !== revision) throw new Error('Global rules changed; reload before saving.');
    if (this.stateFile) {
      const temporary = this.stateFile + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, this.stateFile);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    } else {
      this.value = text;
    }
    return this.read();
  }
}
