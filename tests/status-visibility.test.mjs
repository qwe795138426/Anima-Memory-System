import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import * as utils from '../scripts/utils.js';

const source = readFileSync(new URL('../scripts/status_logic.js', import.meta.url), 'utf8');

// Load the real saveStatusToMessage entry point from status_logic.js with a
// synthetic host, DOM and event bus. The source has no Node-loadable imports
// in the isolated worktree, so extract the exported function like the
// existing status tests do.
function loadSaveStatusToMessage(scope) {
  const start = source.indexOf('export async function saveStatusToMessage(');
  const end = source.indexOf('\nexport async function syncStatusToWorldBook(', start);
  assert.ok(start >= 0 && end > start, 'saveStatusToMessage source markers missing');
  const code = source.slice(start, end).replace(/^export\s+/, '');
  return Function(...Object.keys(scope), `return (${code});`)(...Object.values(scope));
}

function createHarness(options = {}) {
  const {
    msgId = 1,
    body = '正文第一行\n第二行',
    hasUpdateMessageBlock = true,
    saveResultKind = 'true',
    eventSourceKind = 'host',
    eventTypesKind = 'host',
    emitBehavior = 'normal',
    listenerKind = 'replace',
    onWritten = null,
    onRender = null,
    renderThrows = false,
  } = options;

  const chat = [];
  for (let i = 0; i < msgId; i++) {
    const mes = `前文 ${i}`;
    chat.push({ mes, swipes: [mes], swipe_id: 0, is_user: i % 2 === 0, extra: {}, variables: [] });
  }
  const last = { mes: body, swipes: [body], swipe_id: 0, is_user: false, extra: {}, variables: [{ keep: 'yes' }] };
  chat.push(last);
  const dom = chat.map((message, id) => ({ id, html: message.mes }));

  const timeline = [];
  const emits = [];
  const calls = {
    render: [], saves: [], worldbooks: [], reports: [], checks: 0,
    setChatMessages: [], updateVariables: [], warnings: [], errors: [], dispatches: [],
  };
  const listeners = new Map();
  const listenerRegistrations = [];
  let alive = true;
  const invalidate = () => { alive = false; };

  const eventTypes = eventTypesKind === 'host'
    ? { MESSAGE_UPDATED: 'message_updated', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered', USER_MESSAGE_RENDERED: 'user_message_rendered' }
    : eventTypesKind === 'custom'
      ? { MESSAGE_UPDATED: 'host_custom_message_updated', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered', USER_MESSAGE_RENDERED: 'user_message_rendered' }
      : eventTypesKind === 'without-message-updated'
        ? { CHARACTER_MESSAGE_RENDERED: 'character_message_rendered' }
        : undefined;

  const emit = (name, ...args) => {
    timeline.push(['emit', name, args[0]]);
    emits.push({ name, args });
    if (emitBehavior === 'throw-sync') throw new Error('emit sync failure');
    if (emitBehavior === 'reject-async' && name === eventTypes?.MESSAGE_UPDATED) {
      return Promise.reject(new Error('emit async rejection'));
    }
    let result;
    for (const listener of listeners.get(name) ?? []) {
      const value = listener(...args);
      if (value !== undefined) result = value;
    }
    return result;
  };
  const eventSource = eventSourceKind === 'missing'
    ? undefined
    : {
        on(name, listener) {
          listenerRegistrations.push(name);
          const list = listeners.get(name) ?? [];
          list.push(listener);
          listeners.set(name, list);
        },
        ...(eventSourceKind === 'no-emit' ? {} : { emit }),
      };

  const eventName = eventTypes?.MESSAGE_UPDATED;
  if (eventSource && eventName && listenerKind !== 'none') {
    if (listenerKind === 'replace') {
      eventSource.on(eventName, (id) => {
        const node = dom[Number(id)];
        if (node) node.html = node.html.replace(/\{\{ANIMA_STATUS::\d+\}\}/g, '');
      });
    } else if (listenerKind === 'throw-sync') {
      eventSource.on(eventName, () => { throw new Error('listener sync failure'); });
    } else if (listenerKind === 'reject-async') {
      eventSource.on(eventName, () => Promise.reject(new Error('listener async rejection')));
    }
  }
  const initialRegistrations = listenerRegistrations.slice();

  const updateMessageBlock = (id, message) => {
    calls.render.push([id, message]);
    timeline.push(['render', id]);
    if (renderThrows) throw new Error('render failure');
    const node = dom[id];
    if (node) node.html = message?.extra?.display_text ?? message?.mes ?? '';
    onRender?.({ invalidate });
  };

  const ctx = {
    chatId: 'chat', characterId: 0, userName: 'User', chat,
    eventTypes, eventSource,
    async saveChat(options) {
      calls.saves.push(options);
      if (saveResultKind === 'true') return true;
      if (saveResultKind === 'false') return false;
      return undefined;
    },
  };
  if (hasUpdateMessageBlock) ctx.updateMessageBlock = updateMessageBlock;

  const toHelperMessage = (message, id) => ({
    message_id: id,
    message: message.mes,
    swipe_id: message.swipe_id ?? 0,
    is_user: message.is_user,
    role: message.is_user ? 'user' : 'assistant',
    name: message.is_user ? 'User' : 'Assistant',
  });
  const helper = {
    getChatMessages(query) {
      if (typeof query === 'string') return chat.map((message, id) => toHelperMessage(message, id));
      const message = chat[Number(query)];
      return message ? [toHelperMessage(message, Number(query))] : [];
    },
    getVariables({ message_id }) {
      const message = chat[Number(message_id)];
      return structuredClone(message?.variables?.[message.swipe_id ?? 0] ?? {});
    },
    async setChatMessages(rows, opts) {
      calls.setChatMessages.push([rows, opts]);
      for (const row of rows) {
        const message = chat[Number(row.message_id)];
        if (!message) continue;
        if (row.message !== undefined) {
          message.mes = row.message;
          if (Array.isArray(message.swipes)) message.swipes[message.swipe_id ?? 0] = row.message;
        }
        if (row.data !== undefined) {
          message.variables ??= [];
          message.variables[message.swipe_id ?? 0] = row.data;
        }
      }
    },
    async updateVariablesWith(update, { message_id }) {
      const id = Number(message_id);
      calls.updateVariables.push(id);
      const message = chat[id];
      const variables = message?.variables?.[message.swipe_id ?? 0] ?? {};
      const next = update(variables);
      if (message) {
        message.variables ??= [];
        message.variables[message.swipe_id ?? 0] = next;
      }
    },
  };

  const effect = {
    index: msgId,
    last,
    current: () => alive && ctx.chat[msgId] === last,
    async check() { calls.checks++; },
    async report(stage) {
      calls.reports.push(stage);
      if (stage === 'written') onWritten?.({ invalidate });
    },
    prepareStatus() {
      const suffix = `\n\n{{ANIMA_STATUS::${msgId}}}`;
      const message = last.mes.endsWith(suffix) ? last.mes : last.mes + suffix;
      return { message, canSave: () => alive && ctx.chat[msgId] === last };
    },
  };

  const window = {
    TavernHelper: helper,
    dispatchEvent(event) { calls.dispatches.push(event); },
  };
  const consoleMock = {
    log() {},
    warn(...args) { calls.warnings.push(args); },
    error(...args) { calls.errors.push(args); },
  };
  const syncStatusToWorldBook = async (...args) => { calls.worldbooks.push(args); };

  const saveStatusToMessage = loadSaveStatusToMessage({
    ...utils,
    SillyTavern: { getContext: () => ctx },
    window,
    console: consoleMock,
    syncStatusToWorldBook,
  });

  return {
    ctx, chat, last, dom, timeline, emits, calls, effect, helper, eventSource, eventTypes,
    listenerRegistrations, initialRegistrations, saveStatusToMessage, invalidate,
  };
}

test('direct host redraw hides the ANIMA_STATUS macro through a message-level listener', async () => {
  const h = createHarness({ msgId: 1 });
  const originalRender = h.ctx.updateMessageBlock;
  const originalEmit = h.ctx.eventSource.emit;

  const result = await h.saveStatusToMessage(1, { anima_data: { hp: 7 } }, 'auto', h.effect);
  assert.equal(result, true);

  const persisted = '正文第一行\n第二行\n\n{{ANIMA_STATUS::1}}';
  assert.equal(h.last.mes, persisted);
  assert.equal(h.last.swipes[0], persisted);
  assert.ok(h.last.mes.includes('{{ANIMA_STATUS::1}}'), 'persisted message must keep the macro tag');

  assert.ok(!h.dom[1].html.includes('{{ANIMA_STATUS::'), `display still exposes macro: ${h.dom[1].html}`);
  assert.equal(h.dom[1].html, '正文第一行\n第二行\n\n');

  assert.equal(h.calls.render.length, 1);
  assert.equal(h.calls.render[0][0], 1);
  assert.equal(h.calls.render[0][1], h.last);
  assert.equal(h.ctx.updateMessageBlock, originalRender);
  assert.equal(h.ctx.eventSource.emit, originalEmit);
  assert.deepEqual(h.listenerRegistrations, h.initialRegistrations);

  const messageEmits = h.emits.filter(({ name }) => name === h.ctx.eventTypes.MESSAGE_UPDATED);
  assert.equal(messageEmits.length, 1);
  assert.deepEqual(messageEmits[0].args, [1]);
  const renderIndex = h.timeline.findIndex(([kind, id]) => kind === 'render' && id === 1);
  const eventIndex = h.timeline.findIndex(([kind, name]) => kind === 'emit' && name === h.ctx.eventTypes.MESSAGE_UPDATED);
  assert.ok(renderIndex >= 0 && eventIndex > renderIndex, `redraw must precede MESSAGE_UPDATED: ${JSON.stringify(h.timeline)}`);

  assert.equal(h.calls.saves.length, 1);
  assert.deepEqual(h.calls.saves[0], { beforeGeneration: true, throwOnFailure: true });
  assert.deepEqual(h.last.variables, [{ keep: 'yes', anima_data: { hp: 7 } }]);
  assert.deepEqual(h.calls.updateVariables, []);
  assert.equal(h.calls.setChatMessages.length, 1);
  assert.deepEqual(h.calls.setChatMessages[0][1], { refresh: 'none' });
  assert.equal(h.calls.worldbooks.length, 1);
  assert.deepEqual(h.calls.reports, ['save', 'written', 'worldbook']);
  assert.deepEqual(h.calls.dispatches, []);

  const broadcast = h.emits.find(({ name }) => name === 'ANIMA_VARIABLE_UPDATE_ENDED');
  assert.ok(broadcast, 'existing variable broadcast must be preserved');
  assert.equal(broadcast.args[0].type, 'auto');
  assert.equal(broadcast.args[0].messageId, 1);
  assert.deepEqual(broadcast.args[0].newData, { hp: 7 });
  assert.deepEqual(h.emits.map(({ name }) => name), [h.ctx.eventTypes.MESSAGE_UPDATED, 'ANIMA_VARIABLE_UPDATE_ENDED']);
});

for (const { msgId, eventTypesKind, expectedName } of [
  { msgId: 0, eventTypesKind: 'host', expectedName: 'message_updated' },
  { msgId: 6, eventTypesKind: 'custom', expectedName: 'host_custom_message_updated' },
]) {
  test(`status update notifies once with target floor ${msgId} and the host event name`, async () => {
    const h = createHarness({ msgId, eventTypesKind });
    const result = await h.saveStatusToMessage(msgId, { anima_data: { hp: 3 } }, 'auto', h.effect);
    assert.equal(result, true);
    assert.equal(h.ctx.eventTypes.MESSAGE_UPDATED, expectedName);

    const messageEmits = h.emits.filter(({ name }) => name === expectedName);
    assert.equal(messageEmits.length, 1);
    assert.deepEqual(messageEmits[0].args, [msgId]);
    assert.equal(h.emits.filter(({ name }) => name === 'message_updated').length, eventTypesKind === 'custom' ? 0 : 1);

    assert.deepEqual(h.timeline.filter(([kind]) => kind === 'render'), [['render', msgId]]);
    const renderIndex = h.timeline.findIndex(([kind]) => kind === 'render');
    const eventIndex = h.timeline.findIndex(([kind, name]) => kind === 'emit' && name === expectedName);
    assert.ok(renderIndex >= 0 && eventIndex > renderIndex, `redraw must precede event for floor ${msgId}`);

    assert.ok(!h.dom[msgId].html.includes('{{ANIMA_STATUS::'), `display still exposes macro: ${h.dom[msgId].html}`);
    assert.equal(h.dom[msgId].html, '正文第一行\n第二行\n\n');
    assert.ok(h.last.mes.endsWith(`\n\n{{ANIMA_STATUS::${msgId}}}`));
    assert.equal(h.calls.saves.length, 1);
  });
}

const failureModes = [
  { name: 'no listeners', options: { listenerKind: 'none' } },
  { name: 'missing eventSource', options: { eventSourceKind: 'missing', listenerKind: 'none' } },
  { name: 'missing eventTypes', options: { eventTypesKind: 'missing', listenerKind: 'none' } },
  { name: 'eventTypes without MESSAGE_UPDATED', options: { eventTypesKind: 'without-message-updated', listenerKind: 'none' } },
  { name: 'eventSource without emit', options: { eventSourceKind: 'no-emit', listenerKind: 'none' } },
  { name: 'synchronous emit throw', options: { emitBehavior: 'throw-sync', listenerKind: 'none' } },
  { name: 'asynchronous emit rejection', options: { emitBehavior: 'reject-async', listenerKind: 'none' } },
  { name: 'synchronous listener throw', options: { listenerKind: 'throw-sync' } },
  { name: 'asynchronous listener rejection', options: { listenerKind: 'reject-async' } },
];

for (const { name, options } of failureModes) {
  test(`confirmed status write survives ${name}`, async () => {
    const h = createHarness({ msgId: 2, ...options });
    const result = await h.saveStatusToMessage(2, { anima_data: { hp: 4 } }, 'auto', h.effect);
    await tick();
    assert.equal(result, true, `${name} must not turn the confirmed write into failure`);
    assert.equal(h.calls.render.length, 1);
    assert.equal(h.calls.saves.length, 1);
    assert.equal(h.calls.worldbooks.length, 1);
    assert.deepEqual(h.calls.reports, ['save', 'written', 'worldbook']);
    assert.equal(h.calls.errors.length, 0, `outer failure handler should not run: ${JSON.stringify(h.calls.errors)}`);
  });
}

test('old host fallback redraws through the helper without a duplicate MESSAGE_UPDATED', async () => {
  const h = createHarness({ msgId: 1, hasUpdateMessageBlock: false });
  const result = await h.saveStatusToMessage(1, { anima_data: { hp: 5 } }, 'auto', h.effect);
  assert.equal(result, true);
  assert.equal(h.calls.render.length, 0);
  assert.equal(h.calls.setChatMessages.length, 2);
  assert.deepEqual(h.calls.setChatMessages[1][0], [{ message_id: 1 }]);
  assert.equal(h.calls.setChatMessages[1][1], undefined);
  assert.deepEqual(h.emits.map(({ name }) => name), ['ANIMA_VARIABLE_UPDATE_ENDED']);
  assert.equal(h.calls.worldbooks.length, 1);
  assert.equal(h.calls.saves.length, 1);
  assert.equal(h.last.mes, '正文第一行\n第二行\n\n{{ANIMA_STATUS::1}}');
});

test('manual status write keeps the macro tag in storage without a direct-redraw notification', async () => {
  const h = createHarness({ msgId: 1 });
  const result = await h.saveStatusToMessage(1, { anima_data: { hp: 6 } }, 'manual_ui');
  assert.equal(result, undefined);
  assert.equal(h.calls.render.length, 0);
  assert.equal(h.calls.updateVariables.length, 1);
  assert.equal(h.calls.setChatMessages.length, 1);
  assert.equal(h.calls.setChatMessages[0][0][0].message, '正文第一行\n第二行\n\n{{ANIMA_STATUS::1}}');
  assert.equal(h.last.mes, '正文第一行\n第二行\n\n{{ANIMA_STATUS::1}}');
  assert.deepEqual(h.emits.map(({ name }) => name), ['ANIMA_VARIABLE_UPDATE_ENDED']);
  assert.equal(h.calls.worldbooks.length, 1);
});

const invalidModes = [
  { name: 'save rejected', options: { saveResultKind: 'false' }, expectRender: 0, expectSave: 1, expectReports: ['save'], expectSetMessages: 1 },
  { name: 'save unconfirmed', options: { saveResultKind: 'void' }, expectRender: 0, expectSave: 1, expectReports: ['save'], expectSetMessages: 1 },
  { name: 'target invalid before redraw', options: { onWritten: ({ invalidate }) => invalidate() }, expectRender: 0, expectSave: 1, expectReports: ['save', 'written'], expectSetMessages: 1 },
  { name: 'target invalid during direct redraw', options: { onRender: ({ invalidate }) => invalidate() }, expectRender: 1, expectSave: 1, expectReports: ['save', 'written'], expectSetMessages: 1 },
  { name: 'direct redraw throws', options: { renderThrows: true }, expectRender: 1, expectSave: 1, expectReports: ['save', 'written'], expectSetMessages: 1 },
  { name: 'stale target before write', options: {}, invalidateBefore: true, expectRender: 0, expectSave: 0, expectReports: [], expectSetMessages: 0 },
];

for (const mode of invalidModes) {
  test(`status update without a confirmed valid direct redraw does not notify: ${mode.name}`, async () => {
    const h = createHarness({ msgId: 1, ...mode.options });
    if (mode.invalidateBefore) h.invalidate();
    const result = await h.saveStatusToMessage(1, { anima_data: { hp: 8 } }, 'auto', h.effect);
    await tick();
    assert.equal(result, false);
    assert.equal(h.calls.render.length, mode.expectRender);
    assert.equal(h.calls.saves.length, mode.expectSave);
    assert.deepEqual(h.calls.reports, mode.expectReports);
    assert.equal(h.calls.setChatMessages.length, mode.expectSetMessages);
    assert.equal(h.calls.worldbooks.length, 0);
    assert.equal(h.emits.filter(({ name }) => name === h.ctx.eventTypes.MESSAGE_UPDATED).length, 0);
  });
}
