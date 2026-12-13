// ui/presetPanel.js - 右栏预设面板 + 顶栏切换下拉
import { $, $$, esc, toast } from "../utils.js";
import { state, saveUiState } from "../store.js";
import {
  listPresets, getActivePreset, setActivePreset,
  createBlankPreset, duplicatePreset, deletePreset,
  exportPreset, importPreset, upsertPreset, getPreset,
} from "../presetManager.js";
import { openModal, closeModal } from "./modal.js";

/** 渲染右栏预设面板 */
export function renderPresetPanel(){
  const wrap = $("#pane-preset");
  if (!wrap) return;
  const presets = listPresets();
  const activeId = state.ui.activePresetId;

  wrap.innerHTML = `
    <div style="display:flex;gap:6px;margin-bottom:10px">
      <button class="btn-mini" id="btn-new-preset">+ 新建</button>
      <button class="btn-mini" id="btn-import-preset">⇪ 导入</button>
    </div>
  `;
  presets.forEach(p => {
    const item = document.createElement("div");
    item.className = "preset-item" + (p.id === activeId ? " active" : "");
    item.innerHTML = `
      <div class="preset-item-name">${esc(p.name)}</div>
      <div class="preset-item-desc">
        T=${p.temperature} · max=${p.maxTokens} · 历史=${p.historyTail}条
        ${p.id === "preset_default" || p.id === "preset_novel" ? " · 出厂" : ""}
      </div>
      <div class="preset-item-actions">
        <button class="btn-mini" data-act="use">启用</button>
        <button class="btn-mini" data-act="edit">编辑</button>
        <button class="btn-mini" data-act="dup">复制</button>
        <button class="btn-mini" data-act="export">导出</button>
        <button class="btn-mini" data-act="del">删除</button>
      </div>
    `;
    item.querySelector('[data-act="use"]').onclick = () => {
      setActivePreset(p.id);
      saveUiState();
      renderPresetPanel();
      renderPresetSelect();
      toast(`已启用预设「${p.name}」`, "ok");
    };
    item.querySelector('[data-act="edit"]').onclick = () => editPresetModal(p.id);
    item.querySelector('[data-act="dup"]').onclick = () => {
      const cp = duplicatePreset(p.id);
      if (cp){
        setActivePreset(cp.id);
        saveUiState();
      }
      renderPresetPanel();
      renderPresetSelect();
      toast("已复制并启用", "ok");
    };
    item.querySelector('[data-act="export"]').onclick = () => exportPreset(p.id);
    const delBtn = item.querySelector('[data-act="del"]');
    if (delBtn) delBtn.onclick = () => {
      const isFactory = p.id === "preset_default" || p.id === "preset_novel";
      const msg = isFactory
        ? `「${p.name}」是出厂预设，删掉后需要重置数据才能恢复。\n\n确定删除？（当前对话内容不受影响）`
        : `删除预设「${p.name}」？`;
      if (!confirm(msg)) return;
      if (deletePreset(p.id)){
        saveUiState();
        renderPresetPanel();
        renderPresetSelect();
        toast("已删除预设", "ok");
      }
    };
    wrap.appendChild(item);
  });

  $("#btn-new-preset").onclick = () => {
    const name = prompt("新预设名称：", "我的预设");
    if (!name) return;
    const p = createBlankPreset(name);
    // 新预设默认从当前预设复制一份层结构，避免"空白预设什么都不会输出"
    const cur = getPreset(state.ui.activePresetId);
    if (cur){
      p.layers = JSON.parse(JSON.stringify(cur.layers));
      p.layerOrder = [...cur.layerOrder];
      p.layerEnabled = { ...cur.layerEnabled };
      p.temperature = cur.temperature;
      p.maxTokens = cur.maxTokens;
      p.historyTail = cur.historyTail;
      p.language = cur.language || "auto";
      p.suppressOOC = cur.suppressOOC !== false;
      p.description = "基于「" + cur.name + "」创建";
    }
    upsertPreset(p);
    setActivePreset(p.id);      // 新建即启用
    saveUiState();
    renderPresetPanel();
    renderPresetSelect();
    editPresetModal(p.id);
  };
  $("#btn-import-preset").onclick = () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".json";
    inp.onchange = async e => {
      const f = e.target.files[0];
      if (!f) return;
      const text = await f.text();
      const p = importPreset(text);
      if (p){
        renderPresetPanel();
        renderPresetSelect();
        toast(`已导入预设「${p.name}」`, "ok");
      }
    };
    inp.click();
  };
}

/** 渲染顶栏预设下拉 */
export function renderPresetSelect(){
  const sel = $("#topbar-preset-select");
  if (!sel) return;
  const presets = listPresets();
  sel.innerHTML = presets.map(p =>
    `<option value="${esc(p.id)}" ${p.id === state.ui.activePresetId ? "selected" : ""}>${esc(p.name)}</option>`
  ).join("");
}

/** 绑定顶栏下拉切换 */
export function bindPresetSelect(){
  const sel = $("#topbar-preset-select");
  if (!sel) return;
  sel.onchange = () => {
    setActivePreset(sel.value);
    saveUiState();
    renderPresetPanel();
    toast(`已切换到「${getActivePreset().name}」`, "ok");
  };
}

/** 编辑预设模态 */
function editPresetModal(presetId){
  const p = getPreset(presetId);
  if (!p) return;
  const layerLabels = {
    "01_core": "01 · 核心身份约束",
    "02_format": "02 · 输出格式约定",
    "03_char_intro": "03 · 角色描述模板",
    "04_scenario": "04 · 场景模板",
    "05_world": "05 · 世界书注入",
    "06_examples": "06 · 对话样例",
    "07_post": "07 · post_history 模板",
  };

  const layersHtml = p.layerOrder.map(k => {
    const enabled = p.layerEnabled[k] !== false;
    return `
      <div class="form-row" data-layer="${esc(k)}">
        <label style="display:flex;align-items:center;gap:8px">
          <input type="checkbox" ${enabled ? "checked" : ""} data-layer-toggle="${esc(k)}" style="width:auto">
          ${esc(layerLabels[k] || k)}
        </label>
        <textarea rows="3" data-layer-text="${esc(k)}">${esc(p.layers[k] || "")}</textarea>
      </div>
    `;
  }).join("");

  const html = `
    <div class="modal-mask" id="modal-preset-edit">
      <div class="modal modal-wide">
        <button class="modal-close" data-close>×</button>
        <h3>编辑预设 · ${esc(p.name)}</h3>
        <div class="form-row">
          <label>名称</label>
          <input id="pe-name" value="${esc(p.name)}">
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px">
          <div class="form-row">
            <label>温度</label>
            <input id="pe-temp" type="number" step="0.05" min="0" max="2" value="${p.temperature}">
          </div>
          <div class="form-row">
            <label>max_tokens</label>
            <input id="pe-max" type="number" step="50" min="100" max="8000" value="${p.maxTokens}">
          </div>
          <div class="form-row">
            <label>历史保留条数</label>
            <input id="pe-tail" type="number" step="2" min="4" max="100" value="${p.historyTail}">
          </div>
        </div>
        <div class="form-row">
          <label>用户名（{{user}} 替换为）</label>
          <input id="pe-username" value="${esc(p.userName || "你")}">
        </div>
        <div style="display:grid;grid-template-columns:1.4fr 1fr;gap:10px">
          <div class="form-row">
            <label>输出语言</label>
            <select id="pe-language">
              ${[
                ["auto", "自动（跟随角色卡）"],
                ["zh", "强制 简体中文"],
                ["en", "强制 English"],
                ["ja", "强制 日本語"],
                ["ko", "强制 한국어"],
                ["ru", "强制 Русский"],
              ].map(([v, t]) =>
                `<option value="${v}" ${(p.language || "auto") === v ? "selected" : ""}>${t}</option>`
              ).join("")}
            </select>
            <div class="tip">自动模式会统计卡片 description / first_mes 的字符分布来判定，英文卡就回英文</div>
          </div>
          <div class="form-row">
            <label>禁止出戏</label>
            <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;padding-top:8px">
              <input type="checkbox" id="pe-suppress-ooc" ${p.suppressOOC !== false ? "checked" : ""} style="width:auto">
              <span>禁止角色外说明/AI 自称</span>
            </label>
            <div class="tip">会在 prompt 最末尾追加一条硬约束</div>
          </div>
        </div>
        <div class="form-row">
          <label>prompt 分层（勾选启用，占位符：{{char}} {{user}} {{char_description}} {{char_personality}} {{char_scenario}} {{mes_example}} {{char_post_history}} {{lore_injected}}）</label>
          <div class="tip" id="pe-lang-detect" style="color:var(--gold)"></div>
        </div>
        ${layersHtml}
        <div class="modal-btns">
          <button class="btn-ghost" data-close>取消</button>
          <button class="btn-solid" id="pe-save">保存</button>
        </div>
      </div>
    </div>
  `;
  openModal(html);

  // 显示"当前卡片被判定成什么语言"，让用户一眼看出自动模式是否猜对
  (async () => {
    const el = $("#pe-lang-detect");
    if (!el) return;
    const cardId = state.session.cardId || state.ui.activeCardId;
    if (!cardId){
      el.textContent = "（未选择卡片，自动模式将按预设自身的文字判定）";
      return;
    }
    const { loadCard } = await import("../store.js");
    const { detectCardLang, langLabel, resolveTargetLang } = await import("../lang.js");
    const card = loadCard(cardId);
    if (!card) return;
    const cardLang = detectCardLang(card);
    const target = resolveTargetLang(p, card);
    el.innerHTML =
      `当前卡「${esc(card.data.name)}」原文语言：<b>${cardLang === "unknown" ? "无法判定" : langLabel(cardLang)}</b>` +
      ` → 本预设将用 <b>${langLabel(target)}</b> 输出`;
  })();

  $("#pe-save").onclick = () => {
    p.name = $("#pe-name").value.trim() || p.name;
    p.temperature = parseFloat($("#pe-temp").value) || 0.85;
    p.maxTokens = parseInt($("#pe-max").value) || 1500;
    p.historyTail = parseInt($("#pe-tail").value) || 20;
    p.userName = $("#pe-username").value.trim() || "你";
    const langSel = $("#pe-language");
    if (langSel) p.language = langSel.value;
    const oocEl = $("#pe-suppress-ooc");
    if (oocEl) p.suppressOOC = oocEl.checked;
    p.layerOrder.forEach(k => {
      const textEl = document.querySelector(`[data-layer-text="${k}"]`);
      const toggleEl = document.querySelector(`[data-layer-toggle="${k}"]`);
      if (textEl) p.layers[k] = textEl.value;
      if (toggleEl) p.layerEnabled[k] = toggleEl.checked;
    });
    upsertPreset(p);
    closeModal();
    renderPresetPanel();
    renderPresetSelect();
    toast("已保存", "ok");
  };
}
