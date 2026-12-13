// ui/cardList.js - 左栏卡片列表（含搜索 / 分组 / 文件夹）
import { $, esc, toast, avatarColor, downloadJson } from "../utils.js";
import { state, loadCard, saveCard, saveUiState } from "../store.js";
import { listCards, importFromFile, removeCard, exportToJson } from "../cardLoader.js";
import { getAvatarUrl } from "../avatarManager.js";

/* ============== 搜索 / 分组状态（存 ui，刷新保留） ============== */
function ui(){
  if (!state.ui.cardFilter) state.ui.cardFilter = {};
  return state.ui.cardFilter;
}

/** 取一张卡的搜索用文本（名字/昵称/标签/文件夹/描述） */
function searchBlob(meta){
  const card = loadCard(meta.id);
  const d = card?.data || {};
  return [
    meta.name, meta.nickname, (meta.tags || []).join(" "),
    meta.folder || "",
    (d.description || "").slice(0, 400),
    (d.personality || "").slice(0, 200),
  ].join(" ").toLowerCase();
}

/** 按当前搜索/分组设置过滤 */
function applyFilter(cards){
  const f = ui();
  const q = (f.query || "").trim().toLowerCase();
  let out = cards;
  if (q){
    // 多关键词 AND：输入 "魔法 学院" 只留同时命中的
    const terms = q.split(/\s+/).filter(Boolean);
    out = out.filter(meta => {
      const blob = searchBlob(meta) || "";
      return terms.every(t => blob.includes(t));
    });
  }
  const activeTag = f.activeTag;
  if (activeTag && activeTag !== "__all__"){
    if (activeTag === "__untagged__") out = out.filter(c => !(c.tags || []).length);
    else out = out.filter(c => (c.tags || []).includes(activeTag));
  }
  const activeFolder = f.activeFolder;
  if (activeFolder && activeFolder !== "__all__"){
    if (activeFolder === "__nofolder__") out = out.filter(c => !c.folder);
    else out = out.filter(c => (c.folder || "") === activeFolder);
  }
  return out;
}

/** 渲染分组筛选条（标签 / 文件夹 chips） */
function renderGroupBar(allCards){
  const bar = $("#card-group-bar");
  const groupBy = ui().groupBy || "none";
  if (!bar) return;
  if (groupBy !== "tag" && groupBy !== "folder"){
    bar.style.display = "none";
    bar.innerHTML = "";
    return;
  }
  bar.style.display = "flex";
  const active = groupBy === "tag" ? (ui().activeTag || "__all__") : (ui().activeFolder || "__all__");
  let items = [];
  if (groupBy === "tag"){
    const map = new Map();
    allCards.forEach(c => (c.tags || []).forEach(t => map.set(t, (map.get(t) || 0) + 1)));
    items = Array.from(map.entries()).sort((a, b) => b[1] - a[1]).slice(0, 24)
      .map(([t, n]) => ({ key: t, label: t, n }));
  } else {
    const map = new Map();
    allCards.forEach(c => { const k = c.folder || "（未归类）"; map.set(k, (map.get(k) || 0) + 1); });
    items = Array.from(map.entries()).map(([t, n]) => ({
      key: t === "（未归类）" ? "__nofolder__" : t, label: t, n,
    }));
  }
  bar.innerHTML =
    `<button class="cg-chip ${active === "__all__" ? "on" : ""}" data-key="__all__">全部 ${allCards.length}</button>` +
    items.map(it =>
      `<button class="cg-chip ${active === it.key ? "on" : ""}" data-key="${esc(it.key)}">${esc(it.label)}<span class="cg-n">${it.n}</span></button>`
    ).join("");
  bar.querySelectorAll(".cg-chip").forEach(btn => {
    btn.onclick = () => {
      const key = btn.dataset.key;
      if (groupBy === "tag"){
        ui().activeTag = ui().activeTag === key ? "__all__" : key;
      } else {
        ui().activeFolder = ui().activeFolder === key ? "__all__" : key;
      }
      saveUiState();
      renderCardList();
    };
  });
}

/** 渲染左栏卡片列表 */
export function renderCardList(){
  const wrap = $("#card-list");
  if (!wrap) return;
  const all = listCards();
  const groupBy = ui().groupBy || "none";

  if (all.length === 0){
    wrap.innerHTML = `<div class="muted-tip" style="padding:30px 14px">还没有卡片<br><br>点右上角 ⇪ 导入 CCv3 JSON<br>或点 + 新建</div>`;
    renderGroupBar(all);
    return;
  }

  renderGroupBar(all);
  const cards = applyFilter(all);

  if (cards.length === 0){
    wrap.innerHTML = `<div class="muted-tip" style="padding:24px 14px">没有匹配的卡片<br><span style="font-size:11px">试试清空搜索，或点上面的「全部」</span></div>`;
    return;
  }

  // 按分组聚拢
  const groups = new Map();
  for (const meta of cards){
    let key = "";
    if (groupBy === "tag"){
      key = (meta.tags || [])[0] || "（无标签）";
    } else if (groupBy === "folder"){
      key = meta.folder || "（未归类）";
    } else if (groupBy === "recent"){
      const days = (Date.now() - (meta.updatedAt || 0)) / 86400000;
      key = days < 1 ? "今天" : days < 7 ? "最近 7 天" : days < 30 ? "最近 30 天" : "更早";
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(meta);
  }

  wrap.innerHTML = "";
  for (const [gkey, items] of groups){
    if (gkey){
      const h = document.createElement("div");
      h.className = "card-group-head";
      h.textContent = `${gkey} · ${items.length}`;
      wrap.appendChild(h);
    }
    items.forEach(meta => wrap.appendChild(buildCardItem(meta)));
  }
}

/** 构造单个卡片 DOM */
function buildCardItem(meta){
  const item = document.createElement("div");
  item.className = "card-item" + (state.ui.activeCardId === meta.id ? " active" : "");
  item.dataset.cardId = meta.id;
  const firstChar = (meta.name || "?").slice(0, 1);
  const color = avatarColor(meta.name);
  item.innerHTML = `
    <div class="card-item-avatar" style="background:${color}" data-avatar="${esc(meta.avatarId || "")}">
      ${meta.avatarId ? "" : esc(firstChar)}
    </div>
    <div class="card-item-info">
      <div class="card-item-name">${esc(meta.name)}</div>
      <div class="card-item-sub">${esc((meta.tags || []).slice(0, 3).join(" · ") || meta.folder || meta.source || "")}</div>
    </div>
    <div class="card-item-actions">
      <button class="btn-icon" data-act="edit" title="编辑">✎</button>
      <button class="btn-icon" data-act="folder" title="归入文件夹">📁</button>
      <button class="btn-icon" data-act="export" title="导出">⇓</button>
      <button class="btn-icon" data-act="del" title="删除">✕</button>
    </div>
  `;
  // 加载立绘
  if (meta.avatarId){
    getAvatarUrl(meta.avatarId).then(url => {
      if (url){
        const av = item.querySelector(".card-item-avatar");
        if (av) av.innerHTML = `<img src="${url}" alt="">`;
      }
    });
  }
  // 点击切换
  item.onclick = e => {
    if (e.target.closest(".card-item-actions")) return;
    activateCard(meta.id);
  };
  item.querySelector('[data-act="edit"]').onclick = e => {
    e.stopPropagation();
    import("./cardEditor.js").then(m => m.openCardEditor(meta.id));
  };
  // 文件夹归类
  item.querySelector('[data-act="folder"]').onclick = e => {
    e.stopPropagation();
    const card = loadCard(meta.id);
    if (!card) return;
    const next = prompt(
      `给「${meta.name}」设置文件夹\n（留空 = 不归类；同名自动合并成一组）`,
      card.folder || ""
    );
    if (next === null) return;
    card.folder = next.trim();
    saveCard(card);       // saveCard 会同步 cardsIndex，搜索/分组立刻生效
    renderCardList();
    toast(card.folder ? `已归入「${card.folder}」` : "已取消归类", "ok");
  };
  item.querySelector('[data-act="export"]').onclick = e => {
    e.stopPropagation();
    const json = exportToJson(meta.id);
    if (json) downloadJson(json, (meta.name || "card") + ".json");
  };
  item.querySelector('[data-act="del"]').onclick = e => {
    e.stopPropagation();
    if (removeCard(meta.id)){
      renderCardList();
      if (!state.ui.activeCardId){
        const ce = $("#chat-empty"), cm = $("#chat-main"), tn = $("#topbar-card-name");
        if (ce) ce.style.display = "";
        if (cm) cm.style.display = "none";
        if (tn) tn.textContent = "未选择卡片";
      }
    }
  };
  return item;
}

/** 激活一张卡（切换会话） */
export function activateCard(cardId){
  const card = loadCard(cardId);
  if (!card){ toast("卡片不存在", "err"); return; }
  state.ui.activeCardId = cardId;
  state.session.cardId = cardId;
  saveUiState();

  // 更新 UI
  const tn = $("#topbar-card-name");
  if (tn) tn.textContent = card.data.name + (card.data.nickname ? " · " + card.data.nickname : "");
  const ce = $("#chat-empty"), cm = $("#chat-main");
  if (ce) ce.style.display = "none";
  if (cm) cm.style.display = "";
  renderCardList();

  // 触发其他模块（chatEngine/lorePanel/avatarPanel 的钩子）
  document.dispatchEvent(new CustomEvent("airp:card-changed", { detail: { cardId } }));
}

/** 绑定搜索 / 分组控件 */
export function bindCardFilter(){
  const search = $("#card-search");
  const groupSel = $("#card-group-by");
  if (groupSel){
    groupSel.value = ui().groupBy || "none";
    groupSel.onchange = () => {
      ui().groupBy = groupSel.value;
      // 换分组方式时清掉旧筛选，避免"选了标签又切到文件夹"导致列表空
      ui().activeTag = "__all__";
      ui().activeFolder = "__all__";
      saveUiState();
      renderCardList();
    };
  }
  if (search){
    search.value = ui().query || "";
    let timer = null;
    search.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        ui().query = search.value;
        saveUiState();
        renderCardList();
      }, 160);
    };
    search.onkeydown = e => {
      if (e.key === "Escape"){
        search.value = "";
        ui().query = "";
        saveUiState();
        renderCardList();
      }
    };
  }
}

/** 绑定导入按钮 */
export function bindCardImport(){
  const fileInput = $("#file-import-card");
  $("#btn-import-card").onclick = () => fileInput.click();
  fileInput.onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const card = await importFromFile(f);
      toast(`已导入「${card.data.name}」`, "ok");
      renderCardList();
      activateCard(card.id);
    } catch (err) {
      toast("导入失败：" + err.message, "err");
    }
    fileInput.value = "";
  };

  // 拖拽导入（.json / .png 都支持）
  document.addEventListener("dragover", e => { e.preventDefault(); });
  document.addEventListener("drop", async e => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    const lower = (f.name || "").toLowerCase();
    if (!lower.endsWith(".json") && !lower.endsWith(".png")) return;
    try {
      const card = await importFromFile(f);
      toast(`已导入「${card.data.name}」`, "ok");
      renderCardList();
      activateCard(card.id);
    } catch (err) {
      toast("导入失败：" + err.message, "err");
    }
  });
}
