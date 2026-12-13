// ui/lorePanel.js - 右栏世界书图鉴
import { $, $$, esc } from "../utils.js";
import { state, loadCard } from "../store.js";

/** 渲染世界书图鉴 */
export function renderLorePanel(){
  const wrap = $("#pane-lore");
  if (!wrap) return;
  const cardId = state.ui.activeCardId;
  if (!cardId){
    wrap.innerHTML = `<div class="muted-tip" style="padding:30px 14px">选择一张卡片后<br>此处显示其世界书条目</div>`;
    return;
  }
  const card = loadCard(cardId);
  if (!card || !card.lorebook || card.lorebook.entries.length === 0){
    wrap.innerHTML = `<div class="muted-tip" style="padding:30px 14px">此卡没有内嵌世界书</div>`;
    return;
  }
  const lb = card.lorebook;
  const hitIds = new Set(state.session.loreActive?.entryIds || []);

  // 顶部统计
  const enabledCount = lb.entries.filter(e => e.enabled).length;
  const constantCount = lb.entries.filter(e => e.constant && e.enabled).length;
  const hitCount = hitIds.size;
  const statHtml = `
    <div class="lore-stat">
      共 <b>${lb.entries.length}</b> 条｜启用 ${enabledCount}｜常驻 ${constantCount}｜
      本轮命中 <span class="hit">${hitCount}</span>｜token ≈ ${state.session.loreActive?.tokens || 0}
    </div>
  `;

  // 图鉴网格
  const grid = document.createElement("div");
  grid.className = "lore-grid";
  lb.entries.forEach(entry => {
    const card_el = document.createElement("div");
    card_el.className = "lore-card" +
      (hitIds.has(entry.id) ? " hit" : "") +
      (entry.enabled ? "" : " disabled");
    card_el.dataset.entryId = entry.id;
    const badges = [];
    if (entry.constant) badges.push('<span class="lore-badge constant">常驻</span>');
    if (entry.enabled) badges.push('<span class="lore-badge enabled">启用</span>');
    if (hitIds.has(entry.id)) badges.push('<span class="lore-badge hit-now">本轮</span>');
    card_el.innerHTML = `
      <div class="lore-card-name">${esc(entry.name)}</div>
      <div class="lore-card-keys">${esc(entry.keys.slice(0, 4).join(" · "))}${entry.keys.length > 4 ? "…" : ""}</div>
      <div class="lore-card-badges">${badges.join("")}</div>
    `;
    card_el.onclick = () => showLoreDetail(entry, hitIds.has(entry.id));
    grid.appendChild(card_el);
  });

  wrap.innerHTML = statHtml;
  wrap.appendChild(grid);

  // 详情区
  const detail = document.createElement("div");
  detail.id = "lore-detail-wrap";
  wrap.appendChild(detail);
}

function showLoreDetail(entry, isHit){
  const wrap = $("#lore-detail-wrap");
  if (!wrap) return;
  wrap.innerHTML = `
    <div class="lore-detail">
      <div class="lore-detail-name">${esc(entry.name)}${isHit ? ' <span style="font-size:11px;color:var(--gold)">●本轮命中</span>' : ""}</div>
      <div class="lore-detail-content">${esc(entry.content)}</div>
      <div class="lore-detail-keys">
        <b>触发关键词：</b>${esc(entry.keys.join("、")) || "（无，仅靠常驻）"}<br>
        <b>插入顺序：</b>${entry.insertionOrder}　<b>状态：</b>${entry.enabled ? "启用" : "禁用"}${entry.constant ? " · 常驻" : ""}
      </div>
    </div>
  `;
}

/** 当对话发生时刷新命中状态 */
export function updateLoreHits(){
  // 重新渲染面板以反映新的命中
  if (state.ui.rightTab === "lore"){
    renderLorePanel();
  }
}

/** 监听卡片切换 */
export function bindLorePanel(){
  document.addEventListener("airp:card-changed", renderLorePanel);
  document.addEventListener("airp:lore-updated", updateLoreHits);
}
