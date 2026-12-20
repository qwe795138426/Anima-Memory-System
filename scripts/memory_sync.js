import { getSmartCollectionId } from './utils.js';
import { getEffectiveSettings } from './rag_logic.js';
import { getAnimaConfig } from './api.js';
import { getBm25BackendConfig } from './bm25_logic.js';

function snapshot(entries, keys) {
    const rows = new Map();
    for (const entry of entries) {
        if (entry.extra?.createdBy !== 'anima_summary') continue;
        for (const item of entry.extra.history || []) {
            const index = String(item.unique_id ?? item.index);
            if (keys && !keys.has(index)) continue;
            const tag = `<${index}>`;
            const start = entry.content.indexOf(tag);
            const end = entry.content.indexOf(`</${index}>`, start + tag.length);
            if (start < 0 || end < 0) throw Error('Missing summary text');
            rows.set(index, { index, text: entry.content.slice(start + tag.length, end), modified: item.last_modified });
        }
    }
    for (const index of keys || []) if (!rows.has(index)) rows.set(index, { index, text: null });
    return [...rows.values()];
}

// null means the server predates the source-aware API. Never fall through to
// a second embedding request after a timeout or an ambiguous partial write.
export async function syncMemoryIndexes(book, indexes, { repair = false, effect, chatId } = {}) {
    const context = SillyTavern.getContext();
    const collectionId = getSmartCollectionId();
    const owner = chatId ?? context.chatId;
    const current = () => collectionId && owner === SillyTavern.getContext().chatId && collectionId === getSmartCollectionId() && (!effect || effect.current());
    if (!current()) return false;
    const keys = repair ? null : new Set(indexes.map(String));
    const helper = window.TavernHelper;
    try {
        if (await helper.getChatWorldbookName('current') !== book || !current()) return false;
        const expected = snapshot(await helper.getWorldbook(book), keys);
        const settings = { ...context.extensionSettings?.anima_rag, ...getEffectiveSettings() };
        const bm25 = context.extensionSettings?.anima_memory_system?.bm25 || {};
        const vector = settings.rag_enabled !== false && (repair || settings.auto_vectorize !== false);
        const bm25Config = getBm25BackendConfig();
        if (!repair && bm25.auto_build === false) bm25Config.enabled = false;
        const payload = { collectionId, book, expected, vector, bm25Config, repair };
        if (vector && expected.some(x => x.text)) {
            const { url, key, model } = getAnimaConfig()?.api?.rag || {};
            payload.apiConfig = { url, key, model };
        }
        let result;
        // Runner saves the worldbook with a debounce. A 409 means the server
        // could not confirm this snapshot. Never retry a dispatched request.
        for (let attempt = 0; attempt < 9; attempt++) {
            if (!current()) return false;
            if (effect) await effect.check();
            try {
                result = await $.ajax({ url: '/api/plugins/anima-rag/memory/sync', type: 'POST',
                    contentType: 'application/json', data: JSON.stringify(payload), timeout: 120000 });
                break;
            } catch (error) {
                if (error.status === 404) return null;
                if (error.status !== 409 || !error.responseJSON?.retryable || attempt === 8) throw error;
                await new Promise(resolve => setTimeout(resolve, 300));
                if (JSON.stringify(snapshot(await helper.getWorldbook(book), keys)) !== JSON.stringify(expected)) return false;
            }
        }
        if (!current() || await helper.getChatWorldbookName('current') !== book) return false;
        if (effect) await effect.check();
        if (expected.some(row => row.text)) await helper.updateWorldbookWith(book, entries => {
            if (!current() || JSON.stringify(snapshot(entries, keys)) !== JSON.stringify(expected)) return entries;
            for (const entry of entries) {
                if (entry.extra?.createdBy !== 'anima_summary') continue;
                for (const item of entry.extra.history || []) {
                    const key = String(item.unique_id ?? item.index);
                    if (!Object.hasOwn(result.versions, key)) continue;
                    item.vectorized = result.vector;
                    item.is_bm25_synced = result.bm25;
                    item.index_version = result.versions[key];
                }
            }
            return entries;
        });
        if (!result.success) toastr.warning(`索引未同步完成 (${result.failed.join(', ')})，请在向量状态中修复。`);
        return result.success;
    } catch {
        if (current()) toastr.warning('无法核对记忆索引，请在向量状态中修复。');
        return false;
    }
}
