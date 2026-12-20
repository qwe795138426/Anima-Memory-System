import { escapeHtml } from "./utils.js";

async function postBm25(operation, data) {
  const result = await $.ajax({
    url: `/api/plugins/anima-rag/bm25/${operation}`,
    type: "POST",
    contentType: "application/json",
    dataType: "json",
    data: JSON.stringify(data),
  });
  if (result?.success !== true) throw new Error(result?.message || "未收到成功回执");
  return result;
}

export async function rebuildBm25Collection(collectionId, bm25Config) {
  const result = await postBm25("rebuild_collection", { collectionId, bm25Config });
  if (!Number.isSafeInteger(result.count) || result.count < 0) {
    throw new Error("重建回执缺少有效条数");
  }
  return result;
}

// The caller owns dictionary selection and post-commit changes (KB toggles vs chat bindings).
export function bindBm25Action($root, selector, operation, prepare) {
  const rebuild = operation === "rebuild";
  if (!rebuild && operation !== "delete") throw new Error("未知管理操作");
  $root.off("click.animaBm25", selector).on("click.animaBm25", selector, async function () {
    const $button = $(this);
    if ($button.prop("disabled")) return;
    const action = prepare($button);
    if (!action?.name || (action.confirmation && !confirm(action.confirmation))) return;

    const { name, mapping, dictionary } = action;
    const previous = mapping?.[name];
    const original = $button.html();
    let confirmed = false;
    $button.prop("disabled", true).html('<i class="fa-solid fa-spinner fa-spin"></i>');
    try {
      const result = rebuild
        ? await rebuildBm25Collection(name, action.config())
        : await postBm25("delete_single", { libName: name });
      confirmed = true;
      if (rebuild) {
        if (mapping[name] !== previous) {
          toastr.warning("重建期间词典映射已变更，保留新设置，请重新核对。");
          return;
        }
        mapping[name] = { dict: dictionary, dirty: false };
      }
      await action.onSuccess(result);
    } catch (error) {
      const detail = escapeHtml(error?.responseJSON?.message || error?.message || "未知错误");
      if (confirmed) {
        toastr.warning(`后端操作已完成，更新本地状态失败，请核对: ${detail}`);
      } else {
        action.onFailure?.();
        toastr.error(`${rebuild ? "重建" : "删除"}失败: ${detail}`);
      }
    } finally {
      $button.prop("disabled", false).html(original);
    }
  });
}

const PAGE_SIZE = 20;

// Keep independent page cursors and bind only to this modal, even when it is reopened.
export function createSlicePager($body, kind, renderRows) {
  const kb = kind === "kb";
  const prefix = kb ? "btn_kb_modal" : "btn_slice";
  const $list = $body.find(`#${kind}_slice_list_container`);
  let page = 1;
  let items = [];

  function render() {
    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    page = Math.max(1, Math.min(page, pages));
    if (!items.length) {
      const empty = kb ? "该知识库暂无切片数据或已损坏" : "暂无切片记录";
      $list.html(`<div style="padding:20px; text-align:center; color:#aaa;">${empty}</div>`);
      return;
    }
    const start = (page - 1) * PAGE_SIZE;
    const rows = renderRows(items.slice(start, start + PAGE_SIZE), start);
    $list.html(rows + `
      <div class="${kind}-pagination" style="padding-top: 10px; border-top: 1px dashed rgba(255,255,255,0.1); margin-bottom: 10px;${kb ? " display:flex; justify-content:center; align-items:center;" : ""}">
        <button id="${prefix}_prev_page" class="anima-btn secondary small" ${page === 1 ? "disabled" : ""}><i class="fa-solid fa-chevron-left"></i></button>
        <span ${kb ? "" : 'id="slice_page_info"'} style="margin: 0 10px; font-size: 12px; color: #888;">第 ${page} / ${pages} 页</span>
        <button id="${prefix}_next_page" class="anima-btn secondary small" ${page === pages ? "disabled" : ""}><i class="fa-solid fa-chevron-right"></i></button>
      </div>`);
  }

  $body.off(".animaSlicePager")
    .on("click.animaSlicePager", `#${prefix}_prev_page`, () => { page--; render(); })
    .on("click.animaSlicePager", `#${prefix}_next_page`, () => { page++; render(); })
    .on("click.animaSlicePager", ".toggle-content-area", function (event) {
      if (!kb && $(event.target).closest(".btn-rebuild-single-slice").length) return;
      const $content = $(this).closest(".slice-sync-row").find(".anima-history-content");
      const open = $content.is(":visible");
      if (open) $content.slideUp(150);
      else $content.slideDown(150);
      $(this).find(".toggle-icon").css("transform", open ? "rotate(0deg)" : "rotate(90deg)");
    });

  return nextItems => {
    items = nextItems;
    if (kb) page = 1; // KB selection/refresh resets; chat rebuilds keep their current page.
    render();
  };
}

export function renderIndexTags(text, words, kind) {
  const matches = new Set();
  for (const rule of words || []) {
    const index = (rule.index || "").trim();
    if (!index) continue;
    const triggers = (rule.trigger || "").split(kind === "kb" ? /[,，]/ : /[,，|]/)
      .map(value => value.trim()).filter(Boolean);
    // Chat always includes the index itself. KB uses it only as a fallback.
    if (kind !== "kb" || !triggers.length) triggers.push(index);
    if (triggers.some(trigger => text.includes(trigger))) matches.add(index);
  }
  return Array.from(matches, term =>
    `<span class="anima-tag-badge" style="border-color:#3b82f6; color:#60a5fa;">${escapeHtml(term)}</span>`,
  ).join("") || '<span style="color:#666;">(无匹配索引词)</span>';
}

const stopWords = new Set(["放", "回", "问", "手", "耳", "后", "还", "去", "来", "像", "般", "为", "内"]);

export function matchedTerms(item) {
  const terms = item.match && typeof item.match === "object" ? Object.keys(item.match) : item.terms;
  if (!Array.isArray(terms)) return "";
  return terms.filter(term => {
    const word = term.trim();
    return /[\u4e00-\u9fa5a-zA-Z]/.test(word) && !/^[a-zA-Z0-9]$/.test(word) && !stopWords.has(word);
  }).join(", ");
}
