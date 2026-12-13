// ui/swipePanel.js - 分支版本对比视图
// 同一条回复可能有多个 swipe 版本。这里把它们并排摊开：
// 选出最好的、单独改写某一版、删掉废稿，并显示每版是在什么参数下生成的。
import { $, $$, esc, toast, estimateTokens } from "../utils.js";
import { state, loadCard } from "../store.js";
import { renderMarkdown } from "../markdown.js";
import * as chatEngine from "../chatEngine.js";

function fmtTime(ts){
  if (!ts) return "—";
  const d = new Date(ts);
  const p = n => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 打开某条消息的分支对比视图
 * @param {number} msgIdx history 下标
 */
export function openSwipePreview(msgIdx){
  const msg = state.session.history[msgIdx];
  if (!msg || !Array.isArray(msg.swipes) || msg.swipes.length === 0){
    toast("这条消息还没有多个版本", "err");
    return;
  }
  const card = loadCard(state.session.cardId);
  const charName = card?.data?.name || "AI";

  import("./modal.js").then(({ openModal, closeModal }) => {
    const render = () => {
      const cur = state.session.history[msgIdx];
      const active = cur.activeSwipe ?? 0;
      const versions = cur.swipes;

      const cardsHtml = versions.map((v, i) => {
        const m = v.meta || {};
        const isActive = i === active;
        const metaBits = [
          fmtTime(v.ts),
          m.model ? esc(m.model) : "",
          m.temperature != null ? `温度 ${m.temperature}` : "",
          m.promptTokens ? `${m.promptTokens} tokens` : "",
          m.lang ? `语言 ${m.lang}` : "",
          m.loreHits?.length ? `世界书 ${m.loreHits.length} 条` : "",
        ].filter(Boolean);

        return `
          <div class="swipe-card ${isActive ? "on" : ""}" data-v="${i}">
            <div class="swipe-card-head">
              <span class="swipe-card-no">版本 ${i + 1}</span>
              ${isActive ? '<span class="swipe-badge">正在使用</span>' : ""}
              ${v.stopped ? '<span class="swipe-badge warn">被中断</span>' : ""}
              ${v.edited ? '<span class="swipe-badge">已改写</span>' : ""}
              <span class="swipe-card-len">${(v.content || "").length} 字 · ${estimateTokens(v.content)} tokens</span>
            </div>
            <div class="swipe-card-meta">${metaBits.join(" · ") || "（无生成参数记录）"}</div>
            ${m.loreHits?.length ? `<div class="swipe-card-lore">世界书命中：${esc(m.loreHits.join("、"))}</div>` : ""}
            <div class="swipe-card-body">${renderMarkdown(v.content || "")}</div>
            <div class="swipe-card-btns">
              ${isActive
                ? '<button class="btn-mini" disabled>当前版本</button>'
                : `<button class="btn-mini" data-act="use">用这一版</button>`}
              <button class="btn-mini" data-act="edit">改写</button>
              <button class="btn-mini" data-act="copy">复制</button>
              ${versions.length > 1
                ? `<button class="btn-mini" data-act="del" style="color:var(--red);border-color:var(--red)">删除</button>`
                : ""}
            </div>
          </div>
        `;
      }).join("");

      openModal(`
        <div class="modal-mask">
          <div class="modal modal-xwide">
            <button class="modal-close" data-close>×</button>
            <h3>分支对比 · ${esc(charName)} 的第 ${msgIdx + 1} 条回复 <span style="font-size:12px;font-weight:400;color:var(--ink-faint)">共 ${versions.length} 个版本</span></h3>
            <div class="tip" style="margin-bottom:12px">
              并排查看每个版本。先「用这一版」选定，再「改写」做微调；不需要的废稿可以删掉。
            </div>
            <div class="swipe-grid">${cardsHtml}</div>
          </div>
        </div>
      `);

      // 绑定卡片内按钮
      $$(".swipe-card").forEach(cardEl => {
        const vi = parseInt(cardEl.dataset.v);
        cardEl.querySelector('[data-act="use"]')?.addEventListener("click", () => {
          if (chatEngine.setActiveSwipe(msgIdx, vi)){
            toast(`已切换到版本 ${vi + 1}`, "ok");
            closeModal();
            import("./chatView.js").then(m => m.renderChatHistory());
          }
        });
        cardEl.querySelector('[data-act="copy"]')?.addEventListener("click", async () => {
          const text = state.session.history[msgIdx].swipes[vi].content || "";
          try {
            await navigator.clipboard.writeText(text);
            toast("已复制到剪贴板", "ok");
          } catch {
            toast("复制失败（浏览器拒绝）", "err");
          }
        });
        cardEl.querySelector('[data-act="del"]')?.addEventListener("click", () => {
          if (!confirm(`删除版本 ${vi + 1}？删掉后无法恢复。`)) return;
          if (chatEngine.deleteSwipe(msgIdx, vi)){
            toast("已删除该版本", "ok");
            if (state.session.history[msgIdx].swipes.length <= 1){
              closeModal();
              import("./chatView.js").then(m => m.renderChatHistory());
            } else {
              render();
            }
          } else {
            toast("删除失败：至少保留一个版本", "err");
          }
        });
        cardEl.querySelector('[data-act="edit"]')?.addEventListener("click", () => {
          startEdit(cardEl, vi);
        });
      });
    };

    const startEdit = (cardEl, vi) => {
      const bodyEl = cardEl.querySelector(".swipe-card-body");
      const btnsEl = cardEl.querySelector(".swipe-card-btns");
      const original = state.session.history[msgIdx].swipes[vi].content || "";

      bodyEl.innerHTML = `<textarea class="swipe-edit-ta" rows="12">${esc(original)}</textarea>`;
      const ta = bodyEl.querySelector("textarea");
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      btnsEl.innerHTML = `
        <button class="btn-mini" data-act="save">保存</button>
        <button class="btn-mini" data-act="cancel">取消</button>
      `;
      btnsEl.querySelector('[data-act="save"]').onclick = () => {
        const text = ta.value.trim();
        if (!text){ toast("内容不能为空", "err"); return; }
        if (chatEngine.updateSwipe(msgIdx, vi, text)){
          toast("已改写该版本", "ok");
          render();
          import("./chatView.js").then(m => m.renderChatHistory());
        } else {
          toast("保存失败", "err");
        }
      };
      btnsEl.querySelector('[data-act="cancel"]').onclick = () => render();
    };

    render();
  });
}
