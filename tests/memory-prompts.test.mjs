import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { statusPrompts, summaryPrompts } from '../config/memory_prompts.js';
import { defaultStatusPrompts } from '../config/default_status_prompts.js';
import { deepMergeUpdates, extractJsonResult } from '../scripts/utils.js';

function builder(file, name, context) {
  const src = readFileSync(new URL(`../scripts/${file}.js`, import.meta.url), 'utf8');
  const start = src.indexOf(`async function ${name}(`);
  assert.ok(start >= 0);
  const code = src.slice(start, src.indexOf('\n}', start) + 2);
  return Function(...Object.keys(context), `return ${code}`)(...Object.values(context));
}

test('summary separates old context from new events and keeps the previous-summary count', async () => {
  const rules = [
    { type: 'char_info', enabled: false }, { type: 'user_info', role: 'system' },
    { type: 'prev_summaries', role: 'system', count: 10 },
    { content: '建议放置破限内容' }, { content: '{{context}}' }, { content: '建议放置总结的要求，如字数、格式等' },
  ];
  const build = builder('summary_logic', 'requestSummaryFromAPI', {
    summaryPrompts, getContextData: () => ({ charDesc: 'disabled card', userName: 'A', userPersona: 'profile' }),
    processMacros: x => x, getLastSummarizedIndex: () => 2,
    getPreviousSummaries: (i, count) => `prior ${i}/${count}`, generateText: messages => messages,
  });
  const messages = await build({ summary_messages: rules }, [{ role: 'user', content: 'change the appointment' }]);
  assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
  assert.match(messages[0].content, /profile[\s\S]*prior 3\/10/);
  assert.doesNotMatch(messages[0].content, /disabled card/);
  assert.match(messages[1].content, /<new_plot>\s*A: change the appointment\s*<\/new_plot>/);
  const [example] = extractJsonResult(messages[1].content.split('\n').at(-1));
  assert.equal(example.summaries[0].tags.important, false);
  assert.deepEqual(example.dict_updates, []);
  assert.equal(rules.length, 6);
  rules[5].content = 'custom';
  assert.equal(summaryPrompts(rules), rules);
});

test('status uses the actual base and increment and the example preserves unrelated state', async () => {
  const rules = structuredClone(defaultStatusPrompts);
  rules[0].content = 'custom prefix';
  rules[3].enabled = false;
  const before = structuredClone(rules);
  const build = builder('status_logic', 'constructStatusPrompt', {
    statusPrompts, findBaseStatus: () => ({ id: 1, data: { 时间: '周四' } }),
    objectToYaml: obj => `时间: ${obj.时间}`, getIncrementalChatContext: () => ({ text: '借出钥匙' }),
    processMacros: x => x,
  });
  const { messages } = await build({ prompt_rules: rules }, {}, 2);
  assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
  assert.match(messages[0].content, /^custom prefix[\s\S]*<base>\s*时间: 周四\s*<\/base>/);
  assert.match(messages[1].content, /<new_plot>\s*借出钥匙\s*<\/new_plot>/);
  assert.doesNotMatch(messages[1].content, /<thinking>/);
  const [result] = extractJsonResult(messages[1].content.split('\n').at(-1));
  const state = deepMergeUpdates({ 林秋: { 物品栏: { 旧馆钥匙: '原主', 笔: '蓝色' } }, 时间: '周四' }, result.updates);
  assert.deepEqual(state.林秋.物品栏, { 笔: '蓝色' });
  assert.equal(state.陈远.物品栏.旧馆钥匙, '向林秋借用');
  assert.equal(state.时间, '周四');
  assert.deepEqual(rules, before);
  rules[10].content += 'custom';
  assert.equal(statusPrompts(rules), rules);
});
