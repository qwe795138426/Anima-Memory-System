import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { captureChatOwner } from '../scripts/utils.js';

const source = readFileSync(new URL('../scripts/status_logic.js', import.meta.url), 'utf8');
const start = source.indexOf('async function syncStatusToWorldBook(');
const body = source.slice(start, source.indexOf('\n}', start) + 2);
function fixture(entries, changeChat = false) {
  const context = { chatId: 'test', characterId: 0, chat: [] };
  const writes = [];
  const helper = {
    getWorldbook: async () => {
      if (changeChat) context.characterId++;
      return structuredClone(entries);
    },
    createWorldbookEntries: async (_, created) => writes.push(...created),
    updateWorldbookWith: async (_, update) => writes.push(...update(structuredClone(entries))),
  };
  const run = Function('SillyTavern', 'window', 'safeGetChatWorldbookName', 'captureChatOwner', `return ${body}`)(
    { getContext: () => context }, { TavernHelper: helper }, async () => 'book', captureChatOwner);
  return { run, writes };
}
for (const [position, type, role] of [
  ['before_char', 'before_character_definition', 'user'],
  ['after_char', 'after_character_definition', 'assistant'],
  ['at_depth', 'at_depth', 'system'],
  ['after_character_definition', 'after_character_definition', 'user'],
]) {
  for (const existing of [false, true]) test(`${existing ? 'update' : 'create'} status: ${position} / ${role}`, async () => {
    const { run, writes } = fixture(existing ? [{ uid: 7, name: '[anima_status]', extra: { keep: true } }] : []);
    await run({ status_enabled: true, injection_settings: { position, role, depth: 0, order: 0, template: 'test' } });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].position, { type, role, depth: 0, order: 0 });
    assert.equal(writes[0].content, 'test');
    assert.equal(writes[0].strategy.type, 'constant');
    if (existing) assert.deepEqual(writes[0].extra, { keep: true });
  });
}
test('chat switch during book lookup prevents a late manual sync', async () => {
  const { run, writes } = fixture([], true);
  await run({ status_enabled: true });
  assert.deepEqual(writes, []);
});
