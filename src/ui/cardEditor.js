// ui/cardEditor.js - 新建/编辑卡片模态
// 字段：基础信息 + CCv3 核心字段 + 世界书子表
// 用法：
//   openCardEditor()           → 新建
//   openCardEditor(cardId)     → 编辑现有卡

import { $, $$, esc, toast, genId } from "../utils.js";
import { state, saveCard, loadCard, getEffectiveUserPersona } from "../store.js";
import { createBlankCard, normalizeCard } from "../cardLoader.js";
import { openModal, closeModal } from "./modal.js";
import { openCardLint } from "./cardLintModal.js";

/** 打开卡片编辑器 */
export function openCardEditor(cardId){
  const isEdit = !!cardId;
  const card = isEdit ? loadCard(cardId) : createBlankCard("新角色");
  if (!card){ toast("卡片加载失败", "err"); return; }
  const d = card.data;
  // 卡片扩展（authorNote / quickReplies / chatBg / storyState / userPersona）
  if (!d.extensions) d.extensions = {};
  // 有些卡（手搓的、或只有扩展没建世界书的）没有 lorebook 字段，这里兜一下，
  // 否则一开编辑器就 TypeError: reading 'scanDepth'
  if (!card.lorebook) card.lorebook = { entries: [], scanDepth: 16, tokenBudget: 2000 };
  const ext = d.extensions;

  const html = `
    <div class="modal-mask">
      <div class="modal modal-wide">
        <button class="modal-close" data-close>×</button>
        <h3>${isEdit ? "编辑卡片" : "新建卡片"} · <span id="ce-title-name">${esc(d.name)}</span></h3>

        <div class="ce-section">
          <div class="ce-section-title">基础信息</div>
          <div style="display:grid;grid-template-columns:2fr 2fr 1fr;gap:10px">
            <div class="form-row">
              <label>角色名 *</label>
              <input id="ce-name" value="${esc(d.name)}" placeholder="例如：萧炎">
            </div>
            <div class="form-row">
              <label>昵称 / 称号</label>
              <input id="ce-nickname" value="${esc(d.nickname || "")}" placeholder="例如：炎帝">
            </div>
            <div class="form-row">
              <label>标签（逗号分隔）</label>
              <input id="ce-tags" value="${esc((d.tags || []).join(","))}" placeholder="古风,玄幻">
            </div>
          </div>
        </div>

        <div class="ce-section">
          <div class="ce-section-title">角色设定</div>
          <div class="form-row">
            <label>描述 description <span class="ce-tip">角色外貌、背景、身份等</span></label>
            <textarea id="ce-description" rows="4" placeholder="例如：萧炎，乌坦城萧家三公子...">${esc(d.description)}</textarea>
          </div>
          <div class="form-row">
            <label>性格 personality <span class="ce-tip">说话风格、价值观、习惯</span></label>
            <textarea id="ce-personality" rows="2" placeholder="例如：坚韧、冷静、护短...">${esc(d.personality)}</textarea>
          </div>
          <div class="form-row">
            <label>场景 scenario <span class="ce-tip">故事开端、当前处境</span></label>
            <textarea id="ce-scenario" rows="2" placeholder="例如：你穿越到斗气大陆，遇到了正在受苦的萧炎...">${esc(d.scenario)}</textarea>
          </div>
          <div class="form-row">
            <label>开场白 first_mes <span class="ce-tip">角色的第一句话，可以是动作+对话</span></label>
            <textarea id="ce-first-mes" rows="3" placeholder="*萧炎抬起头，眼中带着戒备* 你是谁？">${esc(d.first_mes)}</textarea>
          </div>
          <div class="form-row">
            <label>对话样例 mes_example <span class="ce-tip">可选，给 AI 看的语气参考</span></label>
            <textarea id="ce-mes-example" rows="2" placeholder="<START>\n{{user}}: 你好\n{{char}}: *点头* 你好。">${esc(d.mes_example)}</textarea>
          </div>
        </div>

        <div class="ce-section">
          <div class="ce-section-title">高级（可选）</div>
          <div class="form-row">
            <label>卡片级 system_prompt <span class="ce-tip">优先级最高，会插在 03 层后</span></label>
            <textarea id="ce-system-prompt" rows="2" placeholder="例如：你是萧炎本人，不要脱离斗气大陆世界观...">${esc(d.system_prompt)}</textarea>
          </div>
          <div class="form-row">
            <label>post_history_instructions <span class="ce-tip">每轮对话末尾追加的指令</span></label>
            <textarea id="ce-post-history" rows="2" placeholder="例如：记住萧炎此时还不知道你的身份...">${esc(d.post_history_instructions)}</textarea>
          </div>
          <div class="form-row">
            <label>用户角色覆盖（仅此卡片）<span class="ce-tip">留空则用全局配置（顶栏 ⚙ → 用户角色）</span></label>
            <input type="text" id="ce-persona-name" placeholder="用户名（可选）" value="${esc(ext.userPersona?.name || "")}">
            <textarea id="ce-persona-desc" rows="2" placeholder="此卡片专属的用户身份/外貌/性格描述（可选）...">${esc(ext.userPersona?.description || "")}</textarea>
          </div>
        </div>

        <div class="ce-section">
          <div class="ce-section-title">
            世界书 <span class="ce-tip">条目 = 关键词触发的设定补充</span>
            <button class="btn-mini" id="ce-add-entry" type="button" style="margin-left:10px">+ 加一条</button>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:12px">
            <div class="form-row" style="margin-bottom:0">
              <label>扫描深度（读最近几条对话）</label>
              <input type="number" id="ce-scan-depth" min="1" max="60" value="${card.lorebook.scanDepth || 16}">
            </div>
            <div class="form-row" style="margin-bottom:0">
              <label>token 预算</label>
              <input type="number" id="ce-token-budget" min="200" max="20000" step="100" value="${card.lorebook.tokenBudget || 2000}">
            </div>
            <div class="form-row" style="margin-bottom:0">
              <label>递归扫描</label>
              <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;padding-top:8px">
                <input type="checkbox" id="ce-recursive" ${card.lorebook.recursiveScanning ? "checked" : ""} style="width:auto">
                <span>命中的条目内容再触发新条目</span>
              </label>
            </div>
          </div>

          <div id="ce-entries"></div>
        </div>

        <div class="modal-btns">
          <button class="btn-ghost" id="ce-lint" style="margin-right:auto" title="检查占位符、身份方向、字段缺失、token 体积等问题">🔍 体检</button>
          <button class="btn-ghost" data-close>取消</button>
          <button class="btn-solid" id="ce-save">保存</button>
        </div>
      </div>
    </div>
  `;
  openModal(html);

  // 渲染已有世界书条目
  const entriesWrap = $("#ce-entries");
  card.lorebook.entries.forEach(e => addEntryRow(e));

  // 加条目按钮
  $("#ce-add-entry").onclick = () => addEntryRow();

  // 角色名同步到标题
  $("#ce-name").oninput = e => {
    $("#ce-title-name").textContent = e.target.value || "未命名";
  };

  // 体检：用表单里的"当前值"组一份快照 —— 不必先保存就能查
  function snapshot(){
    const snap = {
      id: card.id,
      name: $("#ce-name").value.trim(),
      data: {
        ...d,
        name: $("#ce-name").value.trim(),
        nickname: $("#ce-nickname").value.trim(),
        tags: $("#ce-tags").value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
        description: $("#ce-description").value,
        personality: $("#ce-personality").value,
        scenario: $("#ce-scenario").value,
        first_mes: $("#ce-first-mes").value,
        mes_example: $("#ce-mes-example").value,
        system_prompt: $("#ce-system-prompt").value,
        post_history_instructions: $("#ce-post-history").value,
      },
      lorebook: { ...card.lorebook, entries: [] },
    };
    $$("#ce-entries .ce-entry").forEach((row, idx) => {
      const nm = row.querySelector(".ce-entry-name").value.trim();
      const content = row.querySelector(".ce-entry-content").value;
      if (!nm && !content.trim()) return;
      snap.lorebook.entries.push({
        id: row.dataset.entryId || "e" + idx,
        name: nm,
        keys: row.querySelector(".ce-entry-keys").value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
        content,
        enabled: row.querySelector(".ce-entry-enabled").checked,
        constant: row.querySelector(".ce-entry-constant").checked,
      });
    });
    // 用户身份：卡片级优先，否则用全局
    const pn = $("#ce-persona-name")?.value.trim() || "";
    snap.data.extensions = { ...(d.extensions || {}) };
    if (pn){
      snap.data.extensions.userPersona = { name: pn, description: $("#ce-persona-desc")?.value.trim() || "" };
    }
    return snap;
  }

  const lintBtn = $("#ce-lint");
  if (lintBtn) lintBtn.onclick = () => {
    const snap = snapshot();
    const persona = getEffectiveUserPersona(card.id);
    // 字段名 → 表单控件，修复回填和"点问题跳转"共用这一张表
    const FIELD_SEL = {
      name: "#ce-name", nickname: "#ce-nickname",
      description: "#ce-description", personality: "#ce-personality",
      scenario: "#ce-scenario", first_mes: "#ce-first-mes",
      mes_example: "#ce-mes-example", system_prompt: "#ce-system-prompt",
      post_history_instructions: "#ce-post-history",
    };
    openCardLint(snap, {
      userName: snap.data.extensions.userPersona?.name || persona.name || "",
      onFix: (fixed) => {
        for (const [k, sel] of Object.entries(FIELD_SEL)){
          const el = $(sel);
          if (el && typeof fixed.data[k] === "string" && el.value !== fixed.data[k]) el.value = fixed.data[k];
        }
        $("#ce-title-name").textContent = fixed.data.name || "未命名";
      },
      onJump: (field) => {
        const el = $(FIELD_SEL[field]);
        if (!el) return;
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.focus({ preventScroll: true });
        el.classList.remove("ce-flash");
        // 强制重排，否则连续点同一条不会重新播放动画
        void el.offsetWidth;
        el.classList.add("ce-flash");
        setTimeout(() => el.classList.remove("ce-flash"), 1600);
      },
    });
  };

  // 保存
  $("#ce-save").onclick = () => {
    const name = $("#ce-name").value.trim();
    if (!name){ toast("角色名不能为空", "err"); return; }

    // 收集字段
    d.name = name;
    d.nickname = $("#ce-nickname").value.trim();
    d.tags = $("#ce-tags").value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    d.description = $("#ce-description").value;
    d.personality = $("#ce-personality").value;
    d.scenario = $("#ce-scenario").value;
    d.first_mes = $("#ce-first-mes").value;
    d.mes_example = $("#ce-mes-example").value;
    d.system_prompt = $("#ce-system-prompt").value;
    d.post_history_instructions = $("#ce-post-history").value;
    // 用户角色覆盖（卡片级）
    const personaName = $("#ce-persona-name")?.value.trim() || "";
    const personaDesc = $("#ce-persona-desc")?.value.trim() || "";
    if (personaName || personaDesc){
      d.extensions.userPersona = { name: personaName, description: personaDesc };
    } else {
      delete d.extensions.userPersona;
    }

    // 收集世界书
    const newEntries = [];
    $$("#ce-entries .ce-entry").forEach((row, idx) => {
      const entryName = row.querySelector(".ce-entry-name").value.trim();
      const keys = row.querySelector(".ce-entry-keys").value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const content = row.querySelector(".ce-entry-content").value;
      const enabled = row.querySelector(".ce-entry-enabled").checked;
      const constant = row.querySelector(".ce-entry-constant").checked;
      const useRegex = !!row.querySelector(".ce-entry-regex")?.checked;
      if (!entryName && !content.trim()) return; // 跳过空行
      newEntries.push({
        id: row.dataset.entryId || genId("e"),
        name: entryName || ("条目 " + (idx + 1)),
        keys, content, enabled, constant,
        useRegex,
        insertionOrder: idx,
        extensions: {},
      });
    });
    card.lorebook.entries = newEntries;
    card.lorebook.scanDepth = parseInt($("#ce-scan-depth")?.value) || 16;
    card.lorebook.tokenBudget = parseInt($("#ce-token-budget")?.value) || 2000;
    card.lorebook.recursiveScanning = !!$("#ce-recursive")?.checked;

    // 同步顶层 name
    card.name = name;
    card.nickname = d.nickname;

    if (saveCard(card)){
      toast(isEdit ? `已保存「${name}」` : `已创建「${name}」`, "ok");
      closeModal();
      document.dispatchEvent(new CustomEvent("airp:card-changed", { detail: { cardId: card.id } }));
      document.dispatchEvent(new CustomEvent("airp:cards-updated"));
    } else {
      toast("保存失败", "err");
    }
  };

  /** 加一行世界书条目 */
  function addEntryRow(entry){
    const e = entry || {
      id: genId("e"), name: "", keys: [], content: "",
      enabled: true, constant: false,
    };
    const row = document.createElement("div");
    row.className = "ce-entry";
    row.dataset.entryId = e.id;
    row.innerHTML = `
      <div class="ce-entry-head">
        <input class="ce-entry-name" placeholder="条目名（如：萧家）" value="${esc(e.name)}">
        <input class="ce-entry-keys" placeholder="触发关键词，逗号分隔" value="${esc(e.keys.join(","))}">
        <label class="ce-entry-flag" title="把关键词当正则（如 /萧(炎|薰儿)/i）"><input type="checkbox" class="ce-entry-regex" ${e.useRegex ? "checked" : ""}>正则</label>
        <label class="ce-entry-flag"><input type="checkbox" class="ce-entry-enabled" ${e.enabled ? "checked" : ""}>启用</label>
        <label class="ce-entry-flag"><input type="checkbox" class="ce-entry-constant" ${e.constant ? "checked" : ""}>常驻</label>
        <button class="btn-icon ce-entry-del" type="button" title="删除此条">✕</button>
      </div>
      <textarea class="ce-entry-content" rows="2" placeholder="条目内容，触发后注入到 prompt 中">${esc(e.content)}</textarea>
    `;
    row.querySelector(".ce-entry-del").onclick = () => row.remove();
    entriesWrap.appendChild(row);
  }
}
