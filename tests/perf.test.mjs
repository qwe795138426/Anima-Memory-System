import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { captureMessageRange } from '../scripts/utils.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

function slice(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing markers: ${startMarker}`);
  return source.slice(start, end);
}

test('extension base path detection is scanned once and cached', () => {
  let scans = 0;
  const script = { src: 'http://host/scripts/extensions/third-party/Anima-Memory-System/index.js' };
  const env = {
    document: { querySelectorAll: () => { scans++; return [script]; } },
    console: { warn() {} },
  };
  vm.runInNewContext(
    slice('let cachedExtensionBasePath', 'function loadLocalLibrary'),
    env,
  );
  assert.equal(env.getExtensionBasePath(), 'http://host/scripts/extensions/third-party/Anima-Memory-System/');
  assert.equal(env.getExtensionBasePath(), 'http://host/scripts/extensions/third-party/Anima-Memory-System/');
  assert.equal(scans, 1);
});

test('failed base path detection is retried instead of cached', () => {
  let scans = 0;
  const env = {
    document: { querySelectorAll: () => { scans++; return []; } },
    console: { warn() {} },
  };
  vm.runInNewContext(
    slice('let cachedExtensionBasePath', 'function loadLocalLibrary'),
    env,
  );
  assert.equal(env.getExtensionBasePath(), 'scripts/extensions/third-party/Anima-Memory-System/');
  assert.equal(env.getExtensionBasePath(), 'scripts/extensions/third-party/Anima-Memory-System/');
  assert.equal(scans, 2);
});

test('startup dependencies are fetched in parallel', async () => {
  const loads = [];
  const pending = [];
  let inits = 0;
  let buttons = 0;
  const env = {
    window: {},
    console: { log() {} },
    initPlugin: () => inits++,
    addExtensionButton: () => buttons++,
    loadLocalLibrary: (path) => {
      loads.push(path);
      return new Promise((resolve) => pending.push(resolve));
    },
  };
  const start = slice('async function startAnima', 'function waitForTavernHelper');
  vm.runInNewContext(start, env);

  const running = env.startAnima();
  // Both requests must be in flight before either dependency resolves.
  assert.deepEqual(loads, ['lib/js-yaml.min.js', 'lib/zod.min.js']);
  assert.equal(pending.length, 2);
  assert.equal(inits, 0);

  pending.forEach((resolve) => resolve());
  await running;
  assert.equal(inits, 1);
  assert.equal(buttons, 1);
});

test('automation checks skip summary settings while generating or summarizing', () => {
  let settingsReads = 0;
  let summarizing = false;
  let runs = 0;
  const timers = new Set();
  const turn = { mes: 'test' };
  const context = { chatId: 'fixture', chat: [turn] };
  const env = {
    context, captureMessageRange,
    SillyTavern: { getContext: () => context },
    managedReply: () => false,
    getSummarySettings: () => { settingsReads++; return { auto_run: true }; },
    getIsSummarizing: () => summarizing,
    runSummarizationTask: () => runs++,
    console: { log() {} },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  const code = slice('const timers = new Map();', 'const delay = ms =>') +
    slice('const captureSummaryTarget =', 'let chatGeneration = 0;');
  vm.runInNewContext(
    code + '\nglobalThis.setActive = (v) => { isGenerationActive = v; };\nglobalThis.triggerAutomationCheck = triggerAutomationCheck;',
    env,
  );

  env.setActive(true);
  env.triggerAutomationCheck('render');
  assert.equal(settingsReads, 0, 'generation must be short-circuited before settings');
  assert.equal(timers.size, 0);

  env.setActive(false);
  summarizing = true;
  env.triggerAutomationCheck('render');
  assert.equal(settingsReads, 0, 'summarization must be short-circuited before settings');
  assert.equal(timers.size, 0);

  summarizing = false;
  env.triggerAutomationCheck('render', 100);
  assert.equal(settingsReads, 1);
  assert.equal(timers.size, 1);
  const flush = () => {
    assert.equal(timers.size, 1);
    const [fn] = timers;
    timers.delete(fn);
    fn();
  };
  flush();
  assert.equal(runs, 1);

  for (const change of ['edit', 'switch', 'replace', 'candidate', 'unknown', 'metadata']) {
    const modes = [];
    let confirmed = true;
    context.captureChatSession = mode => {
      modes.push(mode);
      return () => mode !== 'confirmed' || confirmed;
    };
    context.chatId = 'fixture';
    context.chat = [{ mes: 'current', swipes: ['current', 'other'] }];
    env.triggerAutomationCheck('render');
    env.triggerAutomationCheck('generation_ended');
    assert.deepEqual(modes, ['load', 'confirmed', 'prompt', 'load', 'confirmed', 'prompt']);
    if (change === 'edit') context.chat[0].mes = 'changed';
    if (change === 'switch') context.chatId = 'another';
    if (change === 'replace') context.chat[0] = structuredClone(context.chat[0]);
    if (change === 'candidate') context.chat[0].swipes[1] = 'edited candidate';
    if (change === 'unknown') confirmed = false;
    if (change === 'metadata') context.chatMetadata = { saved: true };
    const before = runs;
    flush();
    assert.equal(runs - before, Number(change === 'metadata'), change);
  }
});
