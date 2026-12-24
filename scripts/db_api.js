import { getAnimaConfig, reportAnimaFailure } from "./api.js";
import { getEffectiveSettings } from "./rag_logic.js";

const notified = new WeakSet();
/**
 * Outer handlers can also see local setup exceptions, before the AJAX callbacks run.
 * @param {unknown} error Rejection identity only
 * @param {'database'|'deletion'} stage Operation
 */
export function reportDatabaseFailure(error, stage) {
  if (!notified.has(error)) reportAnimaFailure(stage, { outcome: 'unconfirmed' });
}

const PLUGIN_API_URL = "/api/plugins/anima-rag";

/**
 * 通用函数：调用后端向量插件 (jQuery 版 - 自动处理 CSRF)
 * @param {string} endpoint - 后端路由，例如 "/insert" 或 "/query"
 * @param {object} payload - 发送的数据
 */
export async function callBackend(endpoint, payload, method = "POST", signal) {
  signal?.throwIfAborted();
  const settings = getAnimaConfig();
  const apiCredentials = settings?.api?.rag || settings?.rag || {};

  if (method === "POST" && (!apiCredentials.key || !apiCredentials.model)) {
    const errMsg = "缺少 API Key 或 Model 配置，请先在设置面板填写！";
    const error = Object.assign(new Error(errMsg), { retryable: false });
    notified.add(error);
    try { window.toastr?.error(errMsg, "Anima API 拦截"); } catch { /* Keep the local refusal. */ }
    throw error;
  }

  const requestBody = {
    ...payload,
    apiConfig: {
      source: apiCredentials.source,
      url: apiCredentials.url,
      key: apiCredentials.key,
      model: apiCredentials.model,
    },
  };

  return new Promise((resolve, reject) => {
    let request, response;
    const abort = () => request?.abort();
    request = $.ajax({
      url: `${PLUGIN_API_URL}${endpoint}`,
      type: method,
      xhr: () => (response = new window.XMLHttpRequest()),
      contentType: "application/json",
      data: JSON.stringify(requestBody),
      timeout: 30000, // 🟢 新增：30秒超时机制，防止请求死锁挂起
      success: (data) => {
        resolve(data);
      },
      error: (_jqXHR, textStatus) => {
        if (signal?.aborted) return reject(signal.reason);
        if (endpoint === '/query') {
          const message = '检索未完成，请核对用量。';
          return reject(Object.assign(new Error(message), { retryable: false }));
        }
        const deleting = ['/delete', '/delete_batch', '/delete_collection'].includes(endpoint);
        const error = new Error(deleting ? '向量删除未确认，请核对数据库。' : '向量请求未确认，请核对数据库。');
        notified.add(error);
        let reason = 'failed';
        try {
          if (textStatus === 'timeout') reason = 'timeout';
          else if (textStatus === 'parsererror') reason = 'format';
          else if (response) reason = response.status ? 'http' : 'network';
        } catch { /* No reliable transport metadata. */ }
        const outcome = deleting ? 'unconfirmed' : method === 'GET' ? 'failed' : 'unknown';
        reportAnimaFailure(deleting ? 'deletion' : 'database', { reason, outcome, response });
        reject(error);
      },
    });
    if (signal) {
      signal.addEventListener('abort', abort, { once: true });
      request.always(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    }
  });
}

export async function getAvailableCollections(signal) {
  const settings = getEffectiveSettings();
  if (settings && settings.rag_enabled === false) {
    return []; // 直接返回空数组
  }
  try {
    return await callBackend("/list", {}, "GET", signal);
    // 注意：如果你之前的 callBackend 只支持 POST，
    // 你可能需要简单修改 callBackend 支持 GET，或者这里直接用 $.get
    // 下面是直接用 $.ajax 的写法，或者你修改 callBackend
  } catch (e) {
    if (!signal?.aborted) reportDatabaseFailure(e, 'database');
    return [];
  }
}

// 🟢 新增：物理删除整个 Collection 文件夹
export async function deleteCollection(collectionId) {
  const settings = getEffectiveSettings(); // 获取当前配置
  if (settings && settings.rag_enabled === false) {
    console.warn("[Anima RAG] 总开关已关闭，拦截数据库删除。");
    return { success: false, message: "RAG Disabled" };
  }
  if (!collectionId) return;

  try {
    const response = await callBackend("/delete_collection", {
      collectionId: collectionId,
    });
    if (!response?.success) reportAnimaFailure('deletion', { outcome: 'unconfirmed' });
    return response;
  } catch (err) {
    reportDatabaseFailure(err, 'deletion');
    return { success: false };
  }
}

export function getChatKbFiles() {
  const context = SillyTavern.getContext();
  if (!context.chatId || !context.chatMetadata) return [];
  return context.chatMetadata["anima_kb_active_files"] || [];
}
