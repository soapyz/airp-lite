// ui/avatarPanel.js - 右栏立绘面板
// 功能：
//   1. 展示当前卡的立绘大图（点击头像后切到这里看）
//   2. 上传/替换当前卡的立绘
//   3. 移除立绘
//   4. 显示立绘元信息（尺寸/大小）
//   5. 「显示方式」切换：完整显示 / 填充(顶部对齐) / 填充(居中)
//      —— 解决竖版超长立绘被 object-fit:cover 居中裁掉脑袋的问题

import { $, esc, toast } from "../utils.js";
import { state, loadCard, saveCard } from "../store.js";
import {
  uploadAvatar, getAvatarUrl, getAvatarMeta, deleteAvatar,
} from "../avatarManager.js";
import { renderCardList } from "./cardList.js";
import { renderChatHistory } from "./chatView.js";

/** 读取（并初始化）立绘显示方式：contain(默认) | cover-top | cover */
function getAvatarFit(card){
  if (!card.data.extensions) card.data.extensions = {};
  const fit = card.data.extensions.avatarFit;
  if (fit === "cover" || fit === "cover-top" || fit === "contain") return fit;
  return "contain";
}

const FIT_LABELS = {
  contain: "完整显示",
  "cover-top": "填充·顶部",
  cover: "填充·居中",
};
const FIT_HINTS = {
  contain: "完整显示，长图会自动缩放到面板高度内（推荐，绝不裁掉头部）",
  "cover-top": "裁切填充，保留图片顶部（脸在上方时选这个）",
  cover: "裁切填充，以图片中心为准（传统做法，长图易切头）",
};

/** 渲染右栏立绘面板 */
export async function renderAvatarPanel(){
  const wrap = $("#pane-avatar");
  if (!wrap) return;
  const cardId = state.ui.activeCardId;
  if (!cardId){
    wrap.innerHTML = `<div class="muted-tip" style="padding:30px 14px">选择一张卡片后<br>此处显示其立绘</div>`;
    return;
  }
  const card = loadCard(cardId);
  if (!card){
    wrap.innerHTML = `<div class="muted-tip" style="padding:30px 14px">卡片加载失败</div>`;
    return;
  }
  const fit = getAvatarFit(card);

  wrap.innerHTML = `
    <div class="avatar-panel-head">
      <div class="avatar-panel-title">${esc(card.data.name)}</div>
      <div class="avatar-panel-sub">立绘（建议竖版 3:4 或 2:3）</div>
    </div>
    <div class="avatar-tall-hint" id="avatar-tall-hint" style="display:none"></div>
    <div class="avatar-preview-wrap" id="avatar-preview-wrap" data-fit="${fit}">
      <div class="avatar-preview-empty">加载中…</div>
    </div>
    <div class="avatar-meta muted-tip" id="avatar-meta"></div>
    <div class="avatar-fit-row" id="avatar-fit-row">
      ${Object.keys(FIT_LABELS).map(k =>
        `<button data-fit="${k}" class="${k === fit ? "on" : ""}">${FIT_LABELS[k]}</button>`
      ).join("")}
    </div>
    <div class="muted-tip" style="font-size:11px;margin-bottom:8px" id="avatar-fit-hint">${FIT_HINTS[fit]}</div>
    <div class="avatar-actions">
      <button class="btn-mini" id="btn-upload-avatar">⇪ 上传 / 替换</button>
      <button class="btn-mini" id="btn-remove-avatar" style="display:none">✕ 移除</button>
    </div>
    <div class="muted-tip" style="margin-top:14px;padding:8px;border-top:1px solid var(--line,#2a2a4a)">
      立绘会随对话头像一起显示；<br>点击聊天区头像可快速切到此面板。<br>
      头像为圆形小图，已统一按<b>顶部对齐</b>裁切，长图不会切到脸。
    </div>
  `;

  // 渲染立绘
  const previewWrap = $("#avatar-preview-wrap");
  const metaEl = $("#avatar-meta");
  const removeBtn = $("#btn-remove-avatar");
  const hintEl = $("#avatar-tall-hint");

  if (card.avatarId){
    const url = await getAvatarUrl(card.avatarId);
    if (url){
      previewWrap.innerHTML = `<img src="${url}" alt="${esc(card.data.name)}" class="avatar-preview-img">`;
      removeBtn.style.display = "";
      const meta = await getAvatarMeta(card.avatarId);
      if (meta){
        metaEl.textContent = `${meta.width}×${meta.height} · ${(meta.size / 1024).toFixed(1)} KB`;
        // 竖长图（比例 1:1.9 以上）给个提示，并推荐顶部对齐
        const ratio = meta.height / (meta.width || 1);
        if (ratio > 1.9){
          if (fit === "contain"){
            hintEl.style.display = "";
            hintEl.innerHTML = `⚠ 这张立绘是竖长图（1:${ratio.toFixed(1)}）。已用「完整显示」避免裁掉头部；若想填满面板请选「填充·顶部」。`;
          } else if (fit === "cover"){
            hintEl.style.display = "";
            hintEl.innerHTML = `⚠ 当前是「填充·居中」，竖长图可能切到头部 —— 建议改成「完整显示」或「填充·顶部」。`;
          }
        }
      }
    } else {
      previewWrap.innerHTML = `<div class="avatar-preview-empty">立绘数据缺失（可能已被清理）</div>`;
    }
  } else {
    previewWrap.innerHTML = `<div class="avatar-preview-empty">暂无立绘<br><br>点击下方按钮上传</div>`;
  }

  // 显示方式切换
  $("#avatar-fit-row").querySelectorAll("[data-fit]").forEach(btn => {
    btn.onclick = () => {
      const next = btn.dataset.fit;
      card.data.extensions.avatarFit = next;
      saveCard(card);
      renderAvatarPanel();
    };
  });

  // 绑定操作
  $("#btn-upload-avatar").onclick = () => {
    const inp = $("#file-import-avatar");
    if (!inp){ toast("找不到文件选择器", "err"); return; }
    inp.value = "";
    inp.onchange = async e => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        toast("压缩上传中…");
        const { avatarId, width, height, compressedSize } = await uploadAvatar(f);
        // 如果之前有旧立绘，删掉（避免 IndexedDB 越攒越多）
        if (card.avatarId && card.avatarId !== avatarId){
          try { await deleteAvatar(card.avatarId); } catch {}
        }
        card.avatarId = avatarId;
        saveCard(card);
        // 同步左栏列表 + 聊天区头像
        renderCardList();
        renderChatHistory();
        renderAvatarPanel();
        toast(`已上传（${width}×${height}，${(compressedSize / 1024).toFixed(1)} KB）`, "ok");
      } catch (err) {
        toast("上传失败：" + err.message, "err");
      }
    };
    inp.click();
  };

  removeBtn.onclick = async () => {
    if (!card.avatarId) return;
    if (!confirm("移除当前立绘？")) return;
    try { await deleteAvatar(card.avatarId); } catch {}
    card.avatarId = null;
    saveCard(card);
    renderCardList();
    renderChatHistory();
    renderAvatarPanel();
    toast("已移除", "ok");
  };
}

/** 绑定立绘面板（监听卡片切换 + tab 切换） */
export function bindAvatarPanel(){
  document.addEventListener("airp:card-changed", () => {
    if (state.ui.rightTab === "avatar") renderAvatarPanel();
  });
  document.addEventListener("airp:right-tab-changed", e => {
    if (e.detail.tab === "avatar") renderAvatarPanel();
  });
}
