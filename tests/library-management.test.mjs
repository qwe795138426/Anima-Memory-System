// Run in an isolated tree with the host's public/lib/jquery-3.5.1.min.js (or ANIMA_TEST_JQUERY).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

// Exercise real jQuery delegation, modal replacement, disabled controls and rendered text.
async function exercise() {
    const errors = [];
    const check = (value, message) => { if (!value) errors.push(message); };
    const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
    const click = async selector => {
        check($(selector).length === 1, `missing or duplicate ${selector}`);
        $(selector).trigger('click');
        await flush();
    };
    const words = [{ index: 'alpha', trigger: 'absent' }, { index: 'beta', trigger: 'hit|other' }, { index: '<tag>', trigger: 'hit' }];
    const mapping = name => ({ [name]: { dict: 'test', dirty: true } });
    const settings = { kb: { dict_mapping: mapping('kb_demo') }, bm25: { custom_dicts: { test: { words } }, dict_mapping: mapping('demo') } };
    const extensions = { anima_bm25_settings: { libs: [{ name: 'demo' }] }, anima_kb_settings: { libs: [{ name: 'kb_demo', bm25_enabled: true }] } };
    const requests = [], notices = [], marked = [];
    const context = { chatId: 'demo.jsonl', characterId: 0, characters: [{ data: { extensions } }],
        extensionSettings: { anima_memory_system: settings }, saveSettingsDebounced() {},
        writeExtensionField: async (_, key, data) => { extensions[key] = data; } };
    const rows = Array.from({ length: 21 }, (_, i) => ({ unique_id: String(i), text: 'alpha hit <unsafe>', fullText: 'alpha hit <unsafe>', is_bm25_synced: false }));
    let agree = false, mode = 'success', release;
    const hit = { score: 1, text: '<unsafe>', terms: ['问', '42', 'x', '<match>'], _is_intent: true };
    Object.assign(window, {
        SillyTavern: { getContext: () => context }, confirm: () => agree,
        toastr: new Proxy({}, { get: (_, name) => msg => notices.push([name, msg]) }),
        getBm25BackendConfig: name => ({ chat: name }), getBm25SyncList: async () => ({ list: rows, wbName: 'synthetic' }),
        markAllBm25SyncedBatch: async ids => marked.push(ids), getLastRetrievalPayload: () => ({ bm25_chat_results: [hit], bm25_kb_results: [hit] }),
        RegexListComponent: class { render() {} }, getRegexModalHTML: () => '',
    });
    $.fx.off = true;
    $.ajax = options => {
        if (options.type === 'GET') {
            const libs = ['demo', 'kb_demo'];
            options.success?.(libs);
            return Promise.resolve(libs);
        }
        if (options.url.endsWith('/view_collection')) return Promise.resolve({ items: rows });
        requests.push([options.url.split('/').pop(), JSON.parse(options.data)]);
        if (mode === 'hold') return new Promise(resolve => { release = resolve; });
        if (mode === 'error') return Promise.reject(Error('offline'));
        if (mode === 'invalid') return Promise.resolve({ success: true, count: -1 });
        return Promise.resolve({ success: mode === 'success', count: 21, message: 'rejected' });
    };
    initKnowledgeSettings();
    initBm25Settings();
    await flush();
    await click('#btn_bm25_manage_libs');
    await click('.btn-rebuild-modal-lib');
    await click('.btn-del-modal-lib');
    await click('.btn-del-bm25');
    await click('.btn-rebuild-bm25');
    await click('.anima-close-kb-modal');
    check(requests.length === 0 && marked.length === 0, 'cancel issued a write');
    agree = true;
    for (const kb of [false, true]) {
        const name = kb ? 'kb_demo' : 'demo';
        const map = (kb ? settings.kb : settings.bm25).dict_mapping;
        const prepare = async () => { if (kb) await click('.btn-rebuild-bm25'); };
        const rebuild = kb ? '#btn_modal_confirm_bm25' : '.btn-rebuild-modal-lib';
        const remove = kb ? '.btn-del-bm25' : '.btn-del-modal-lib';
        for (mode of ['error', 'rejected']) {
            await prepare();
            notices.length = 0;
            await click(rebuild);
            check(map[name].dirty && !$(rebuild).prop('disabled') && notices.at(-1)?.[0] === 'error', `${name} ${mode} rebuild`);
            notices.length = 0;
            await click(remove);
            check($(remove).length && !$(remove).prop('disabled') && notices.at(-1)?.[0] === 'error', `${name} ${mode} delete`);
        }
        mode = 'invalid';
        await prepare();
        await click(rebuild);
        check(map[name].dirty && notices.at(-1)?.[0] === 'error', `${name} invalid count`);
        mode = 'hold';
        await prepare();
        await click(rebuild);
        map[name] = { dict: 'updated', dirty: true };
        release({ success: true, count: 21 });
        await flush();
        check(map[name].dirty && map[name].dict === 'updated' && notices.at(-1)?.[0] === 'warning', `${name} stale receipt`);
        map[name] = { dict: 'test', dirty: true };
        await prepare();
        const start = requests.length;
        await click(rebuild);
        check($(rebuild).prop('disabled') && map[name].dirty, `${name} pending state`);
        $(rebuild).trigger('click');
        check(requests.length === start + 1, `${name} duplicate request`);
        release({ success: true, count: 21 });
        await flush();
        check(!map[name].dirty && !$(rebuild).prop('disabled'), `${name} confirmed rebuild`);
        const [action, payload] = requests[start];
        check(action === 'rebuild_collection' && payload.collectionId === name, `${name} rebuild target`);
        check(kb ? payload.bm25Config.dictionary[1].trigger === 'hit|other' : payload.bm25Config.chat === 'test', `${name} dictionary`);
        check(marked.length === 1 && marked[0].length === 21, `${name} sync ownership`);
        mode = 'success';
        await click(remove);
        check(requests.at(-1)[0] === 'delete_single' && requests.at(-1)[1].libName === name, `${name} delete target`);
        check(kb ? $('.btn-del-bm25').length === 1 : !$('.bm25-modal-row').length && !extensions.anima_bm25_settings.libs.length, `${name} delete UI`);
    }
    for (const kb of [false, true]) {
        const root = kb ? '#kb_slice_list_container' : '#bm25_slice_list_container';
        const open = kb ? '#btn_kb_manage_modal' : '#btn_bm25_scan_build';
        await click(open);
        await click(open);
        check($(`${root} .slice-sync-row`).length === 20, `${root} page size`);
        const tags = $(`${root} .tags-view-mode`).first().text();
        check(tags.includes('<tag>') && tags.includes('alpha') === !kb && tags.includes('beta') === !kb, `${root} rule differences`);
        check(!$(`${root} unsafe, ${root} tag`).length, `${root} escaping`);
        const header = $(`${root} .toggle-content-area`).first();
        header.click();
        check(header.next().is(':visible') && header.find('.toggle-icon')[0].style.transform === 'rotate(90deg)', `${root} expand`);
        header.click();
        check(!header.next().is(':visible'), `${root} collapse`);
        await click(kb ? '#btn_kb_modal_next_page' : '#btn_slice_next_page');
        check($(`${root} .slice-sync-row`).length === 1, `${root} next`);
        await click(kb ? '#btn_modal_kb_refresh' : '#btn_bm25_sync_refresh');
        check($(`${root} .slice-sync-row`).length === (kb ? 20 : 1), `${root} refresh policy`);
        await click(kb ? '#btn_kb_view_log' : '#btn_bm25_view_log');
        const log = $(kb ? '#anima-kb-modal-body' : '#anima-bm25-modal-body');
        check(log.text().includes('<match>') && !log.text().includes('42,') && !log.find('match,unsafe').length, `${root} log filtering`);
        check(log.text().includes(kb ? '命中核心词' : '意图锁定实体'), `${root} log labels`);
    }
    check(requests.length === 16, 'unexpected request count ' + requests.length);
    // The automatic pass uses the same two distinct dictionary encodings. Keep the
    // incremental path idle: this fixture has no model or text-generation endpoint.
    rows.forEach(row => { row.is_bm25_synced = true; });
    settings.bm25.dict_mapping = mapping('archive');
    settings.kb.dict_mapping = mapping('kb_demo');
    $('#bm25_auto_build').prop('checked', true);
    for (mode of ['rejected', 'success']) {
        const start = requests.length;
        await click('#btn_bm25_work_save');
        const [chat, kb] = requests.slice(start).map(([, payload]) => payload);
        check(requests.length === start + 2 && chat.collectionId === 'archive' && chat.bm25Config.chat === 'test' &&
            kb.collectionId === 'kb_demo' && kb.bm25Config.dictionary.length === 3, `automatic targets ${mode}`);
        check([settings.bm25.dict_mapping.archive, settings.kb.dict_mapping.kb_demo].every(info => info.dirty === (mode !== 'success')), `automatic receipts ${mode}`);
        check(marked.length === 1, 'historical rebuild marked current chat');
    }
    return errors;
}

test('chat and knowledge management: receipts, cancel, rebuild/delete, pagination and logs', t => {
    const dir = mkdtempSync(join(tmpdir(), 'anima-ui-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    copyFileSync(process.env.ANIMA_TEST_JQUERY || new URL('../../../../../lib/jquery-3.5.1.min.js', import.meta.url), join(dir, 'jquery.js'));
    const read = name => readFileSync(new URL(`../scripts/${name}.js`, import.meta.url), 'utf8');
    const bundle = (name, names) => `Object.assign(window, (() => {${read(name).replace(/^import [^;]*;/gm, '').replace(/^export /gm, '')}\nreturn {${names}};})());`;
    const escape = read('utils').match(/function escapeHtml\(text\) \{[\s\S]*?\n\}/)[0];
    const scripts = [escape, bundle('bm25_management', 'bindBm25Action,rebuildBm25Collection,createSlicePager,renderIndexTags,matchedTerms'),
        bundle('knowledge', 'initKnowledgeSettings,loadAndRenderKbList'), bundle('bm25', 'initBm25Settings')];
    writeFileSync(join(dir, 'ui.js'), scripts.join('\n') + `\n(${exercise})().then(errors => document.body.textContent = JSON.stringify(errors), err => document.body.textContent = err.stack);`);
    const page = join(dir, 'test.html');
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><body><div id="tab-knowledge"></div><div id="tab-bm25"></div><script src="jquery.js"></script><script src="ui.js"></script>');
    const result = spawnSync(process.env.CHROME_BIN || '/opt/google/chrome/chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-dev-shm-usage', `--user-data-dir=${dir}/profile`, '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 0, result.stderr.slice(-800));
    assert.equal(result.stdout.match(/<body>([\s\S]*)<\/body>/)?.[1].slice(0, 1000), '[]');
});
