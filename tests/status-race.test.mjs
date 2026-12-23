import { apiEvidence, reportAnimaFailure } from '../scripts/api.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import * as utils from '../scripts/utils.js';

for (const mode of ['switch', 'edit', 'draft', 'unchanged']) {
  test(`summary commit checks source range after ${mode}`, async () => {
    const src = readFileSync(new URL('../scripts/summary_logic.js', import.meta.url), 'utf8');
    const start = src.indexOf('async function runSummarizationTask(');
    const code = src.slice(start, src.indexOf('\n}', src.indexOf('} = {}) {', start)) + 2);
    const ctx = { chatId: 'same', characterId: 0, chat: [{ mes: 'a' }, { mes: 'b' }] };
    if (mode === 'draft') ctx.chat[1].extra = { background_draft: 'pending' };
    const calls = [], errors = [];
    const noop = () => {};
    const scope = {
      ...utils, reportAnimaFailure, SillyTavern: { getContext: () => ctx }, getSummarySettings: () => ({}),
      window: { TavernHelper: { getChatMessages: () => ctx.chat } }, document: { dispatchEvent: noop },
      getLastSummarizedId: () => -1, getIndexConflictInfo: async () => null,
      processMessagesWithRegex: msgs => msgs, extractDictUpdates: () => [{ index: 'alice' }],
      console: { log: noop, warn: noop, error: (...args) => errors.push(args) }, setTimeout: fn => fn(),
      requestSummaryFromAPI: async () => {
        calls.push('request');
        if (mode === 'switch') ctx.characterId++;
        if (mode === 'edit') ctx.chat[0].mes = 'different';
        return '{"summaries":[{"summary":"ok"}]}';
      },
      autoUpdateDictionary: () => calls.push('dictionary'), saveSummaryBatchToWorldbook: () => calls.push('worldbook'),
      handlePostSummary: () => calls.push('progress'),
    };
    const run = Function(...Object.keys(scope), `let isSummarizing = false; return ${code}`)(...Object.values(scope));
    await run({ force: true, customRange: { start: 0, end: 1 }, manualIndex: 1 });
    assert.deepEqual(errors, []);
    assert.deepEqual(calls, mode === 'draft' ? [] : mode === 'unchanged' ? ['request', 'dictionary', 'worldbook', 'progress'] : ['request']);
  });
}

function setup(overrides = {}) {
  const src = readFileSync(new URL('../scripts/status_logic.js', import.meta.url), 'utf8');
  const start = src.indexOf('async function triggerStatusUpdate(');
  const code = src.slice(start, src.indexOf('\n}', start) + 2);
  const noop = () => {};
  const ctx = { chatId: 'same', characterId: 0, chat: [{ mes: 'a', swipe_id: 0 }] };
  const pending = [], writes = [];
  const SillyTavern = { getContext: () => ctx };
  const scope = {
    ...utils, apiEvidence, reportAnimaFailure, SillyTavern, window: { dispatchEvent: noop }, activeStatusUpdates: new Set(),
    console: { log: noop, warn: noop, error: noop }, getStatusSettings: noop, getContextData: noop,
    constructStatusPrompt: async () => ({ messages: ['prompt'], baseStatus: { data: {} } }),
    throwIfStatusSyncAborted: noop, generateText: () => new Promise(resolve => pending.push(resolve)),
    validateStatusData: data => data, showStatusChangeToast: noop, isStatusAbortError: () => false,
    showStatusErrorToast: noop, saveStatusToMessage: async () => { writes.push(ctx.characterId); },
  };
  Object.assign(scope, overrides);
  const run = Function(...Object.keys(scope), `return ${code}`)(...Object.values(scope));
  return { ctx, run, pending, writes };
}

for (const valid of [true, false]) {
  test(`detached status revalidates locally with no model call: ${valid}`, async () => {
    let paid = 0, checks = 0, validated = 0;
    const { ctx, run, writes } = setup({
      window: { dispatchEvent() {}, _: {}, Zod: { z: {} } },
      generateText: () => { paid++; throw Error('unexpected request'); },
      validateStatusData: data => { validated++; if (!valid) throw Error('invalid'); return data; },
    });
    const effect = { needsValidation: true, index: 0, last: ctx.chat[0], current: () => true,
      async check() { checks++; }, async report() {} };
    await run(0, { effect, recovered: { updates: { hp: 4 } } });
    assert.equal(paid, 0);
    assert.equal(validated, 1);
    assert.equal(checks, valid ? 2 : 1);
    assert.deepEqual(writes, valid ? [0] : []);
  });
}

test('automatic status passes through the caller signal without creating a deadline', async () => {
  const owner = new AbortController();
  let observed, calls = 0;
  const { ctx, run } = setup({ generateText: async (_m, _p, _c, options) => {
    calls++;
    observed = options.signal;
    return '{"updates":{}}';
  } });
  const effect = { index: 0, last: ctx.chat[0], current: () => true, async begin() {}, async report() {} };
  assert.equal(await run(0, { effect, signal: owner.signal }), true);
  assert.equal(observed, owner.signal);
  owner.abort();
  assert.equal(observed.aborted, true);
  assert.equal(calls, 1);
});

for (const mode of ['format', 'http', 'invalid', 'network', 'empty', 'unchanged']) {
  test('status reports ' + mode + ' once without retry, staging or writing', async () => {
    let paid = 0;
    const reports = [];
    const rateLimit = new Error('sensitive');
    const { ctx, run, writes } = setup({
      apiEvidence: error => error === rateLimit ? { reason: 'http', status: 429 } : undefined,
      window: { dispatchEvent() {}, _: {}, Zod: { z: {} } },
      generateText: async (_messages, _purpose, _config, options) => {
        paid++;
        if (mode === 'http') throw rateLimit;
        if (mode === 'network') throw Error('sensitive');
        options.onFirst(); options.onFirst();
        return { empty: '', format: 'not-json', invalid: '{"updates":{"hp":5}}', unchanged: '{"updates":{}}' }[mode];
      },
      validateStatusData: () => { throw Error('invalid input'); },
    });
    const effect = { index: 0, last: ctx.chat[0], current: () => true, async begin() {},
      report: async (stage, code) => { reports.push([stage, code]); }, checkpoint: () => assert.fail('unexpected staging') };
    assert.equal(await run(0, { effect }), mode === 'unchanged');
    assert.deepEqual(reports.at(-1), [mode, mode === 'http' ? 429 : undefined]);
    assert.equal(reports.filter(([stage]) => stage === 'first').length, ['network', 'http'].includes(mode) ? 0 : 1);
    assert.equal(paid, 1);
    assert.deepEqual(writes, []);
  });
}

for (const mode of ['switch', 'edit', 'swipe', 'replace']) {
  test(`Anima ignores stale status after ${mode}`, async () => {
    const { ctx, run, pending, writes } = setup();
    const first = run(0);
    await tick();
    if (mode === 'switch') ctx.characterId++;
    if (mode === 'edit') ctx.chat[0].mes = 'edited';
    if (mode === 'swipe') ctx.chat[0].swipe_id++;
    if (mode === 'replace') ctx.chat[0] = { ...ctx.chat[0] };
    pending[0]('{"updates":{"时间":"下午"}}');
    assert.equal(await first, false);
    assert.deepEqual(writes, []);
  });
}

test('Anima isolates same-numbered floors across chats while coalescing duplicates', async () => {
  const { ctx, run, pending, writes } = setup();
  const first = run(0);
  await tick();
  assert.equal(await run(0), false);
  ctx.characterId++;
  ctx.chat = [{ mes: 'b', swipe_id: 0 }];
  const second = run(0);
  await tick();
  assert.equal(pending.length, 2);
  for (const resolve of pending) resolve('{"updates":{"时间":"下午"}}');
  assert.deepEqual(await Promise.all([first, second]), [false, true]);
  assert.deepEqual(writes, [1]);
});
