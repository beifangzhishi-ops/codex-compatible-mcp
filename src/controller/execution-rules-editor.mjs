// A presentation/editing adapter for simple generated rules, never an authorization matcher.
import { validatePrefixTokens } from '../runtime/sandbox/shell-policy-parser.mjs';

const decisions = ['allow', 'prompt', 'forbidden'];

export function simpleRules(text) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = /^\s*prefix_rule\(\s*pattern\s*=\s*(\[.*\])\s*,\s*decision\s*=\s*"(allow|prompt|forbidden)"\s*\)\s*$/.exec(line);
    if (!match) return null;
    let tokens;
    try { tokens = validatePrefixTokens(JSON.parse(match[1])); } catch { return null; }
    if (!tokens) return null;
    rows.push({ index, tokens, decision: match[2] });
  }
  return { lines, rows };
}

export function editExecutionRules(policy, params) {
  const current = policy.readRules();
  const revision = params.get('revision');
  if (current.revision !== revision) throw new Error('执行权限规则已更新，请刷新后重试。');
  const action = params.get('action');
  if (action === 'execution_rules_save') return policy.saveRules(params.get('policy'), revision);
  const simple = simpleRules(current.text);
  if (!simple) throw new Error('请使用原始规则编辑器修改高级规则。');
  const { lines, rows } = simple;
  const index = Number(params.get('index'));
  if (action !== 'execution_rule_add' && (!params.has('index') || !rows.some(row => row.index === index))) {
    throw new Error('找不到命令规则。');
  }
  if (action === 'execution_rule_delete') lines.splice(index, 1);
  else {
    let tokens;
    try { tokens = validatePrefixTokens(JSON.parse(params.get('tokens'))); } catch {}
    const decision = params.get('decision');
    if (!tokens || !decisions.includes(decision)) throw new Error('请输入有效的 JSON 命令参数数组和决策。');
    const line = 'prefix_rule(pattern=[' + tokens.map(t => JSON.stringify(t)).join(', ') + '], decision="' + decision + '")';
    if (action === 'execution_rule_add') {
      if (lines.at(-1) === '') lines.pop();
      lines.push(line, '');
    } else if (action === 'execution_rule_edit') lines[index] = line;
    else throw new Error('Invalid execution rule action.');
  }
  return policy.saveRules(lines.join('\n'), revision);
}
