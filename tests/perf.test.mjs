import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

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
  const env = {
    getSummarySettings: () => { settingsReads++; return { auto_run: true }; },
    getIsSummarizing: () => summarizing,
    runSummarizationTask: () => runs++,
    console: { log() {} },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  const code = slice('let debounceTimer = null;', 'let chatGeneration = 0;');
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
  for (const fn of timers) fn();
  assert.equal(runs, 1);
});
