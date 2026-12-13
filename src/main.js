// main.js - 应用入口
// 启动流程：
//   1. initStore：从 localStorage 恢复 apiCfg / presets / cardsIndex / ui
//   2. 确保出厂预设存在（首次启动时 fetch data/presets/default.json）
//   3. 挂载 window.__airp（供 modal.js 等老引用使用，也便于调试）
//   4. 绑定顶栏（API 配置按钮、设置菜单）
//   5. 绑定右栏 tab 切换
//   6. 调用各 UI 模块的 render / bind
//   7. 如果上次有激活卡，自动恢复会话

import { $, $$, toast, esc } from "./utils.js";
import {
  state, initStore, saveApiCfg, saveUiState, upsertPreset, getPreset,
  clearAllData, hasApi, isLocalEndpoint, getDeletedFactoryPresets,
  unmarkFactoryPresetDeleted,
} from "./store.js";
import { testApi } from "./api.js";
import { refreshCtxLimit } from "./ui/ctxMeter.js";
import { openMobilePanel } from "./ui/mobilePanel.js";
import { renderCardList, bindCardImport, bindCardFilter, activateCard } from "./ui/cardList.js";
import { bindLorePanel, renderLorePanel } from "./ui/lorePanel.js";
import { renderPresetPanel, renderPresetSelect, bindPresetSelect } from "./ui/presetPanel.js";
import { bindAvatarPanel, renderAvatarPanel } from "./ui/avatarPanel.js";
import { bindChatView, renderChatHistory, refreshTokenEst } from "./ui/chatView.js";
import { renderNotePanel } from "./ui/notePanel.js";
import { renderQrPanel, renderQuickRepliesBar } from "./ui/qrPanel.js";
import { renderBgPanel, refreshChatBg } from "./ui/bgPanel.js";
import { renderGalleryPanel } from "./ui/galleryPanel.js";
import { renderSpritePanel } from "./ui/spritePanel.js";
import { renderBgmPanel } from "./ui/bgmPanel.js";
import { renderStoryPanel } from "./ui/storyPanel.js";
import { openModal, closeModal, openApiModal } from "./ui/modal.js";
import { openCardEditor } from "./ui/cardEditor.js";

/* ============== 出厂预设注册 ============== */
async function ensureDefaultPreset(){
  // 用户主动删掉的出厂预设，不要偷偷加回来
  const deleted = new Set(getDeletedFactoryPresets());

  // 1. 扮演预设
  if (!getPreset("preset_default") && !deleted.has("preset_default")){
    try {
      const resp = await fetch("./data/presets/default.json");
      if (!resp.ok) throw new Error("fetch " + resp.status);
      upsertPreset(await resp.json());
      console.log("[airp] 出厂预设「扮演」已注册");
    } catch (e) {
      console.warn("[airp] 扮演预设加载失败，使用内置兜底", e);
      upsertPreset({
        id: "preset_default",
        name: "扮演·第一人称沉浸",
        description: "通用角色扮演预设",
        temperature: 0.85, maxTokens: 1500, historyTail: 20, userName: "你",
        layers: {
          "01_core": "你正在与 {{user}} 进行一场沉浸式的角色扮演。你必须完全入戏，绝不跳出角色。",
          "02_format": "输出格式：动作神态用 *斜体*；对话直接写；长度 200-500 字。",
          "03_char_intro": "你扮演的角色是 {{char}}。\n\n{{char_description}}\n\n{{char_personality}}",
          "04_scenario": "{{char_scenario}}",
          "05_world": "{{lore_injected}}",
          "06_examples": "{{mes_example}}",
          "07_post": "{{char_post_history}}",
        },
        layerOrder: ["01_core","02_format","03_char_intro","04_scenario","05_world","06_examples","07_post"],
        layerEnabled: { "01_core":true,"02_format":true,"03_char_intro":true,"04_scenario":true,"05_world":true,"06_examples":true,"07_post":true },
      });
    }
  }
  // 2. 小说预设
  if (!getPreset("preset_novel") && !deleted.has("preset_novel")){
    try {
      const resp = await fetch("./data/presets/novel.json");
      if (!resp.ok) throw new Error("fetch " + resp.status);
      upsertPreset(await resp.json());
      console.log("[airp] 出厂预设「小说」已注册");
    } catch (e) {
      console.warn("[airp] 小说预设加载失败", e);
    }
  }
  // 3. 出厂预设升级：用 schemaVersion 做幂等式升级，不覆盖用户自己的改动
  //    （以前是「02_format 里没有『关键岔口』就强制覆盖」，会把用户手改的格式层冲掉）
  for (const factoryId of ["preset_default", "preset_novel"]){
    if (deleted.has(factoryId)) continue;
    const fileName = factoryId === "preset_default" ? "default.json" : "novel.json";
    try {
      const resp = await fetch("./data/presets/" + fileName);
      if (!resp.ok) continue;
      const filePreset = await resp.json();
      const local = getPreset(factoryId);
      if (!local) continue;
      const fileVer = Number(filePreset.schemaVersion) || 0;
      const localVer = Number(local.schemaVersion) || 0;
      if (localVer >= fileVer) continue; // 已是最新，什么都不动

      let dirty = false;
      local.schemaVersion = fileVer;

      // 名称/描述跟随出厂
      if (local.name !== filePreset.name){ local.name = filePreset.name; dirty = true; }
      if (local.description !== filePreset.description){ local.description = filePreset.description; dirty = true; }

      // 语言锁定相关的新字段：只补缺失，不覆盖用户选择
      if (local.language == null){ local.language = filePreset.language || "auto"; dirty = true; }
      if (local.suppressOOC == null){ local.suppressOOC = filePreset.suppressOOC !== false; dirty = true; }

      // schemaVersion 3：出厂预设的「输出语言」默认值从 auto 改成 zh。
      // 老版本（schemaVersion < 3）里只要还是 auto（= 从没手动选过），就一次性迁到 zh；
      // 用户自己选过 en/ja/… 的不动。
      if (localVer < 3 && local.language === "auto"){
        local.language = filePreset.language || "zh";
        dirty = true;
      }

      // 02_format 升级：把老版那句"严格使用简体中文（除非卡片本身设定其他语言）"替换掉
      // —— 正是这个"除非"给了模型讲中文的借口，英文卡也会照样回中文。
      const fmt = local.layers?.["02_format"];
      if (typeof fmt === "string" && fmt.includes("除非卡片本身设定其他语言")){
        local.layers["02_format"] = fmt
          .replace(
            /- 严格使用简体中文（除非卡片本身设定其他语言）\n?/,
            "- 输出语言由 system 末尾的「语言硬约束」统一决定，不要自行切换\n"
          );
        dirty = true;
      }

      if (dirty) upsertPreset(local);
    } catch {}
  }
}

/* ============== 顶栏 ============== */
function updateApiStatus(){
  const dot = $("#api-dot");
  const label = $("#api-label");
  if (!dot || !label) return;
  if (hasApi()){
    dot.className = "api-dot ok";
    // 模型名的常驻显示交给旁边的 #topbar-model，
    // 这里只报连接状态 —— 否则本地模型的完整路径会把顶栏挤爆，还和芯片重复。
    label.textContent = "已连接";
    label.title = state.apiCfg.base + (state.apiCfg.key ? "" : "\n本地服务，无 key");
    updateTopbarModel();
  } else {
    dot.className = "api-dot off";
    label.textContent = "未配置";
    label.title = "点击配置 API";
    updateTopbarModel();
  }
}

/**
 * 顶栏常驻当前模型名
 *
 * 本地 llama.cpp 的 model 名往往是完整路径（D:/AI/GGUF\Qwen3.8-35B-….gguf），
 * 原样塞进顶栏会把整行挤爆，所以只显示文件名、去掉 .gguf 后缀，超长再省略，
 * 完整值挂在 title 上，hover 就能看到。
 */
function updateTopbarModel(){
  const el = $("#topbar-model");
  if (!el) return;
  if (!hasApi() || !state.apiCfg.model){
    el.textContent = "";
    el.title = "";
    el.removeAttribute("data-on");
    return;
  }
  const raw = String(state.apiCfg.model);
  // 反斜杠和斜杠都当分隔符用 —— Windows 路径两种都有
  const base = raw.split(/[\\/]/).pop() || raw;
  const short = base.replace(/\.gguf$/i, "");
  el.textContent = short.length > 26 ? short.slice(0, 25) + "…" : short;
  const thinkLabel = { off: "关", on: "开", auto: "跟随模型" }[state.apiCfg.thinking] || "关";
  el.title = `当前模型：${raw}\n服务：${state.apiCfg.base}\n思考：${thinkLabel}`;
  el.setAttribute("data-on", "1");
}

/* ============== 主题 ==============
 * 4 套全部是"中性底 + 单一强调色"，不带彩度，避免多色调互相打架。
 * 顶栏小按钮点一下就顺着轮转；设置里可以直接选具体哪一套。
 */
export const THEMES = [
  { id: "dark",       label: "石墨黑", icon: "🌙", desc: "中性石墨 + 香槟金" },
  { id: "dark-teal",  label: "墨青",   icon: "🌊", desc: "深墨青 + 青瓷绿" },
  { id: "light",      label: "宣纸白", icon: "☀️", desc: "暖米白 + 赭金" },
  { id: "light-grey", label: "云白",   icon: "🌤", desc: "冷调纯白 + 青灰" },
];

function applyTheme(theme){
  const t = THEMES.some(x => x.id === theme) ? theme : "dark";
  document.documentElement.setAttribute("data-theme", t);
  const btn = $("#btn-theme-toggle");
  if (btn){
    btn.textContent = THEMES.find(x => x.id === t).icon;
    btn.title = "切换主题（当前：" + THEMES.find(x => x.id === t).label + "）";
  }
  state.ui.theme = t;
}

function toggleTheme(){
  const idx = Math.max(0, THEMES.findIndex(x => x.id === state.ui.theme));
  const next = THEMES[(idx + 1) % THEMES.length];
  applyTheme(next.id);
  saveUiState();
  toast("主题：" + next.label, "ok");
}

function bindThemeToggle(){
  const btn = $("#btn-theme-toggle");
  if (btn) btn.onclick = toggleTheme;
}

/* ============== 头像大小 / 形状 / 裁切焦点 ============== */
const AVATAR_SIZES = ["s", "m", "l", "xl", "xxl", "custom"];

/**
 * 头像档位。size=custom 时用 px 直接写死像素，其余档位由 CSS 变量控制。
 * 三档以上都走 body 属性，切档不会触发消息重渲染。
 */
function applyAvatarSize(size, px){
  const v = AVATAR_SIZES.includes(size) ? size : "m";
  state.ui.avatarSize = v;
  const raw = Number(px);
  const n = Number.isFinite(raw) && raw > 0
    ? Math.min(160, Math.max(24, Math.round(raw)))
    : (state.ui.avatarPx || 90);
  state.ui.avatarPx = n;
  document.body.setAttribute("data-avatar-size", v);
  if (v === "custom") document.body.style.setProperty("--avatar-size", n + "px");
  else document.body.style.removeProperty("--avatar-size");
}

/** 形状（圆/圆角方/方）+ 竖版立绘裁切焦点（0=顶部 100=底部） */
function applyAvatarLook(shape, focus){
  state.ui.avatarShape = ["circle", "rounded", "square"].includes(shape) ? shape : "circle";
  const raw = Number(focus);
  state.ui.avatarFocus = Number.isFinite(raw) ? Math.min(100, Math.max(0, Math.round(raw))) : 12;
  document.body.setAttribute("data-avatar-shape", state.ui.avatarShape);
  document.body.style.setProperty("--avatar-focus", state.ui.avatarFocus + "%");
}

/** 沉浸模式要用的两个悬浮元素，懒创建一次即可 */
function ensureImmersiveChrome(){
  if (!$("#immersive-hotzone")){
    const hot = document.createElement("div");
    hot.id = "immersive-hotzone";
    // 鼠标触到屏幕最上沿就把顶栏叫出来；离开顶栏 400ms 后自动收回
    hot.addEventListener("mouseenter", () => {
      const tb = $("#topbar");
      if (tb) tb.classList.add("pinned");
    });
    document.body.appendChild(hot);
  }
  if (!$("#btn-immersive-exit")){
    const btn = document.createElement("button");
    btn.id = "btn-immersive-exit";
    btn.textContent = "⛶";
    btn.title = "退出沉浸模式（Esc 或 Ctrl+Shift+F）";
    btn.onclick = () => applyImmersive(false);
    document.body.appendChild(btn);
  }
  if (!$("#topbar").dataset.immersiveBound){
    $("#topbar").dataset.immersiveBound = "1";
    $("#topbar").addEventListener("mouseleave", () => {
      if (!document.body.classList.contains("immersive")) return;
      setTimeout(() => {
        const tb = $("#topbar");
        if (tb && !tb.matches(":hover")) tb.classList.remove("pinned");
      }, 400);
    });
  }
}

export function applyImmersive(on){
  ensureImmersiveChrome();
  document.body.classList.toggle("immersive", !!on);
  state.ui.immersive = !!on;
  if (!on) $("#topbar")?.classList.remove("pinned");
  saveUiState();
  const btn = $("#btn-immersive");
  if (btn){
    btn.textContent = on ? "⛶ 退出沉浸" : "⛶ 沉浸模式";
    btn.title = on ? "恢复左右栏（Esc）" : "隐藏左右栏，让聊天区占满屏幕（Ctrl+Shift+F）";
    btn.classList.toggle("active", !!on);
  }
  // 布局变了，让聊天区对齐到底部
  const log = $("#chat-log");
  if (log) log.scrollTop = log.scrollHeight;
}

/**
 * 窄屏抽屉：手机上左右栏是滑出式面板（对应顶栏的 ☰ / ▤ 两个按钮）。
 * 桌面上这两个按钮被 CSS 隐藏，这里绑了也不会有副作用。
 */
function bindMobileShell(){
  const closeAll = () => document.body.classList.remove("show-left", "show-right");
  const cardsBtn = $("#btn-mobile-cards");
  const panelBtn = $("#btn-mobile-panel");
  if (cardsBtn) cardsBtn.onclick = () => {
    const on = !document.body.classList.contains("show-left");
    closeAll();
    if (on) document.body.classList.add("show-left");
  };
  if (panelBtn) panelBtn.onclick = () => {
    const on = !document.body.classList.contains("show-right");
    closeAll();
    if (on) document.body.classList.add("show-right");
  };
  const scrim = $("#mobile-scrim");
  if (scrim) scrim.onclick = closeAll;
  // 选完卡自动收起左栏，省一次点击
  document.addEventListener("airp:card-changed", closeAll);
  // 手机上点了右上角 tab，留在右栏里方便连着调，不自动收
}

function bindImmersive(){
  // 工具栏那个按钮才是主入口（设置弹窗里的同名按钮另有 id，避免 ID 冲突）
  const tb = $("#btn-immersive");
  if (tb) tb.onclick = () => applyImmersive(!state.ui.immersive);
  document.addEventListener("keydown", e => {
    // Ctrl+Shift+F 进出，Esc 只负责退出（避免误触进入）
    if (e.ctrlKey && e.shiftKey && (e.key === "F" || e.key === "f")){
      e.preventDefault();
      applyImmersive(!state.ui.immersive);
    } else if (e.key === "Escape" && state.ui.immersive){
      // 模态框开着时 Esc 归模态框，别把沉浸模式一起关了
      if (document.querySelector(".modal-mask")) return;
      applyImmersive(false);
    }
  });
}

function bindTopbar(){
  // API 配置按钮
  $("#btn-topbar-api").onclick = () => {
    openApiModal();
    // openApiModal 只渲染表单，保存/测试逻辑在这里绑定（解耦 modal.js 与 store）
    setTimeout(() => {
      function readForm(){
        state.apiCfg.base = $("#cfg-base").value.trim() || "https://api.deepseek.com/v1";
        state.apiCfg.key = $("#cfg-key").value.trim();
        state.apiCfg.model = $("#cfg-model").value.trim() || "deepseek-chat";
        const layoutEl = $("#cfg-msg-layout");
        state.apiCfg.msgLayout = layoutEl ? layoutEl.value : "auto";
        const streamEl = $("#cfg-stream");
        state.apiCfg.streamEnabled = streamEl ? streamEl.value !== "off" : true;
        const thinkEl = $("#cfg-thinking");
        state.apiCfg.thinking = thinkEl ? thinkEl.value : "off";
        const webEl = $("#cfg-websearch");
        state.apiCfg.webSearch = webEl ? webEl.value : "auto";
        // 上下文窗口：空 / 0 / 非数字 → 0（自动），交给 api.detectCtxLimit 去探
        const ctxEl = $("#cfg-ctx-size");
        const ctxRaw = ctxEl ? parseInt(ctxEl.value, 10) : 0;
        state.apiCfg.ctxSize = Number.isFinite(ctxRaw) && ctxRaw > 0 ? ctxRaw : 0;
      }
      const saveBtn = $("#btn-save-api");
      const testBtn = $("#btn-test-api");
      if (saveBtn){
        saveBtn.onclick = () => {
          readForm();
          // 云端服务必须填 key；本地端点（llama.cpp/Ollama/LM Studio）可留空
          if (!state.apiCfg.key && !isLocalEndpoint(state.apiCfg.base)){
            toast("云端服务需要填 API Key（本地服务可留空）", "err");
            return;
          }
          saveApiCfg();
          updateApiStatus();
          // 换了服务/模型，上下文上限可能完全变了：强制重探一次并刷新圆圈
          refreshCtxLimit(true).then(() => refreshTokenEst());
          closeModal();
          toast(
            state.apiCfg.key
              ? "API 配置已保存"
              : "API 配置已保存（本地服务，无 key）",
            "ok"
          );
        };
      }
      if (testBtn){
        testBtn.onclick = async () => {
          // 先临时应用表单值再测
          readForm();
          const ok = await testApi();
          if (ok) updateApiStatus();
        };
      }
    }, 0);
  };

  // 背景音乐开关
  const bgmBtn = $("#btn-bgm");
  if (bgmBtn) bgmBtn.onclick = async () => {
    const m = await import("./bgm.js");
    const on = m.toggleBgm();
    bgmBtn.textContent = on ? "🎵" : "🔇";
    bgmBtn.style.opacity = on ? "" : ".5";
    toast(on ? "背景音乐已开" : "背景音乐已关", "ok");
  };

  // 设置菜单
  $("#btn-topbar-menu").onclick = async () => {
    const { isArchiveSupported, isArchiveEnabled, enableArchive, disableArchive } =
      await import("./chatArchive.js");
    const archiveSupported = isArchiveSupported();
    const archiveEnabled = archiveSupported ? await isArchiveEnabled() : false;

    openModal(`
      <div class="modal-mask">
        <div class="modal modal-wide">
          <button class="modal-close" data-close>×</button>
          <h3>设置</h3>

          <div class="form-row">
            <label>👤 用户角色（user persona）</label>
            <div style="display:flex;flex-direction:column;gap:6px">
              <input type="text" id="cfg-persona-name" placeholder="你的名字（默认空，prompt 用「你」）" value="${(state.ui.userPersona?.name || "").replace(/"/g, "&quot;")}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 10px;color:var(--ink)">
              <textarea id="cfg-persona-desc" rows="4" placeholder="你的身份 / 外貌 / 性格描述（可选），将以「用户身份」段注入 prompt，让 AI 全程认识你是谁。例如：&#10;一个穿越到水浒世界的现代青年，身手不错但不会武功，熟知 108 将的命运。" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 10px;color:var(--ink);font-family:inherit;resize:vertical">${(state.ui.userPersona?.description || "").replace(/</g, "&lt;")}</textarea>
              <div style="display:flex;gap:10px;align-items:center">
                <div id="persona-avatar-preview" class="persona-avatar-preview"><span>无</span></div>
                <div style="display:flex;flex-direction:column;gap:4px">
                  <div style="display:flex;gap:8px;align-items:center">
                    <button class="btn-mini" id="btn-persona-avatar">上传我的头像</button>
                    <button class="btn-mini" id="btn-persona-avatar-clear">清除</button>
                  </div>
                  <span style="font-size:11.5px;color:var(--ink-faint)">留言气泡左侧就显示它</span>
                </div>
                <input type="file" id="file-persona-avatar" accept="image/*" style="display:none">
              </div>
              <div style="display:flex;gap:8px;align-items:center">
                <button class="btn-mini" id="btn-save-persona">保存用户角色</button>
                <span style="font-size:12px;color:var(--ink-faint)" id="persona-status">${state.ui.userPersona?.name || state.ui.userPersona?.description ? "已配置" : "未配置"}</span>
              </div>
            </div>
            <div class="tip">对所有卡片生效。如果当前卡片需要不同的身份，可在卡片编辑器「高级 → 用户角色覆盖」单独设置。</div>
          </div>

          <div class="form-row">
            <label>🎨 外观</label>
            <div id="theme-picker" class="theme-picker">
              ${THEMES.map(t => `
                <button class="theme-chip" data-theme-id="${t.id}" title="${t.desc}">
                  <span class="theme-chip-icon">${t.icon}</span>
                  <span class="theme-chip-label">${t.label}</span>
                </button>
              `).join("")}
            </div>
            <div class="avatar-ctl">
              <div class="avatar-ctl-row">
                <span class="avatar-ctl-label">头像大小</span>
                <select id="cfg-avatar-size" class="avatar-ctl-select">
                  <option value="s"  ${state.ui.avatarSize === "s"  ? "selected" : ""}>小（28px）</option>
                  <option value="m"  ${(state.ui.avatarSize || "m") === "m" ? "selected" : ""}>中（36px，默认）</option>
                  <option value="l"  ${state.ui.avatarSize === "l"  ? "selected" : ""}>大（48px）</option>
                  <option value="xl" ${state.ui.avatarSize === "xl" ? "selected" : ""}>特大（60px）</option>
                  <option value="xxl" ${state.ui.avatarSize === "xxl" ? "selected" : ""}>超大（90px）</option>
                  <option value="custom" ${state.ui.avatarSize === "custom" ? "selected" : ""}>自定义…</option>
                </select>
                <span id="cfg-avatar-px-wrap" class="avatar-ctl-px" ${state.ui.avatarSize === "custom" ? "" : "hidden"}>
                  <input type="number" id="cfg-avatar-px" min="24" max="160" step="2"
                         value="${state.ui.avatarPx || 90}"> px
                </span>
              </div>
              <div class="avatar-ctl-row">
                <span class="avatar-ctl-label">形状</span>
                <select id="cfg-avatar-shape" class="avatar-ctl-select">
                  <option value="circle"  ${(state.ui.avatarShape || "circle") === "circle"  ? "selected" : ""}>圆形</option>
                  <option value="rounded" ${state.ui.avatarShape === "rounded" ? "selected" : ""}>圆角方形</option>
                  <option value="square"  ${state.ui.avatarShape === "square"  ? "selected" : ""}>方形</option>
                </select>
              </div>
              <div class="avatar-ctl-row">
                <span class="avatar-ctl-label">裁切焦点</span>
                <input type="range" id="cfg-avatar-focus" min="0" max="100" step="1"
                       value="${state.ui.avatarFocus == null ? 12 : state.ui.avatarFocus}" class="avatar-ctl-range">
                <span id="cfg-avatar-focus-val" class="avatar-ctl-val">${state.ui.avatarFocus == null ? 12 : state.ui.avatarFocus}%</span>
              </div>
              <div class="tip" style="margin-top:2px">竖版立绘塞进小方框时，靠「裁切焦点」往上调就能露出脸；默认 12% 已经偏上，全身图建议 0–10%，半身图 10–25%。</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:10px">
              <button class="btn-mini" id="btn-immersive-from-settings">⛶ 沉浸模式</button>
              <span style="font-size:12px;color:var(--ink-faint)">快捷键 Ctrl+Shift+F，Esc 退出</span>
            </div>
            <div class="tip">主题切换即时生效并记住。内容区实际宽度 ≈ 窗口宽 − 240（卡片列表）− 300（右栏），屏幕窄时可以开沉浸模式让聊天区占满。</div>
          </div>

          <div class="form-row">
            <label>💬 结尾选项 / 分支</label>
            <div style="display:flex;flex-direction:column;gap:8px">
              <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer">
                <input type="checkbox" id="cfg-enable-options" ${state.ui.enableOptions !== false ? "checked" : ""}>
                <span>把 AI 回复结尾的编号列表识别为可点按钮</span>
              </label>
              <div style="display:flex;gap:8px;align-items:center;font-size:13px">
                <span style="color:var(--ink-dim)">点选项时：</span>
                <select id="cfg-option-action" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
                  <option value="fill" ${(state.ui.optionAction || "fill") === "fill" ? "selected" : ""}>填入输入框，可改完再发（推荐）</option>
                  <option value="send" ${state.ui.optionAction === "send" ? "selected" : ""}>直接发送</option>
                </select>
              </div>
              <div style="display:flex;gap:8px;align-items:center;font-size:13px">
                <span style="color:var(--ink-dim)">点选项发送时：</span>
                <select id="cfg-option-format" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
                  <option value="asterisk" ${(state.ui.optionSendFormat || "asterisk") === "asterisk" ? "selected" : ""}>⭐ 用星号包裹 *旁白*（推荐）</option>
                  <option value="quote" ${state.ui.optionSendFormat === "quote" ? "selected" : ""}>❝ 用引号包裹 “对白”</option>
                  <option value="paren" ${state.ui.optionSendFormat === "paren" ? "selected" : ""}>（用括号包裹）</option>
                  <option value="plain" ${state.ui.optionSendFormat === "plain" ? "selected" : ""}>原样发送</option>
                </select>
              </div>
              <div style="display:flex;gap:8px;align-items:center">
                <button class="btn-mini" id="btn-save-options">保存选项设置</button>
                <span style="font-size:12px;color:var(--ink-faint)" id="options-status">当前：${state.ui.enableOptions !== false ? "启用" : "已关闭"}，${({asterisk:"星号",quote:"引号",paren:"括号",plain:"原样"})[state.ui.optionSendFormat || "asterisk"]}发送</span>
              </div>
            </div>
            <div class="tip">用星号包裹后，AI 会把选项当成「动作/旁白」而不是「你说的台词」，避免旁白被误读成对白。关掉开关则不再生成可点按钮，编号列表按普通文字显示。<br>
              「填入输入框」下双击选项可直接发送；选项行尾还有个「🎲 换一批走向」，让 AI 从当前剧情重新提几个方向（不发送任何消息）。</div>
          </div>

          <div class="form-row">
            <label>🔊 TTS 朗读</label>
            <div id="tts-cfg-root" style="display:flex;flex-direction:column;gap:6px">
              <!-- 由 JS 动态渲染（区分 browser / qwen / openai / local 四种 provider） -->
            </div>
            <div class="tip">浏览器内置朗读：免费、离线、零配置（手机需要系统装了中文语音引擎）。其它语音后端只在电脑版可用。</div>
          </div>

          <div class="form-row">
            <label>数据管理</label>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn-mini" id="btn-export-all">⇓ 导出全部数据（JSON）</button>
              <button class="btn-mini" id="btn-import-all">⇪ 导入数据（合并）</button>
              <input type="file" id="file-import-all" accept=".json" style="display:none">
              <button class="btn-mini" id="btn-restore-factory">↺ 恢复出厂预设</button>
              <button class="btn-mini" id="btn-clear-all" style="color:var(--red,#e63946)">✕ 清空所有数据</button>
            </div>
            <div class="tip">导出包含：API 配置、所有预设、所有卡片、所有对话历史、全部立绘（base64）。文件可能较大，属正常。</div>
          </div>

          <div class="form-row">
            <label>关于</label>
            <div class="tip">
              airp · AI 角色扮演工坊 v0.9.2<br>
              支持 SillyTavern CCv2/v3 / PNG 角色卡<br>
              所有数据存于浏览器本地（localStorage + IndexedDB），不上传
            </div>
          </div>

          <div class="modal-btns">
            <button class="btn-solid" data-close>关闭</button>
          </div>
        </div>
      </div>
    `);

    setTimeout(() => {
      // TTS 配置渲染
      renderTtsSettings();
      // 图像生成配置渲染
      renderImageSettings();

      const archiveBtn = $("#btn-toggle-archive");
      const exportBtn = $("#btn-export-all");
      const clearBtn = $("#btn-clear-all");
      const savePersonaBtn = $("#btn-save-persona");
      const saveOptionsBtn = $("#btn-save-options");

      const mobBtn = $("#btn-mobile-access");
      if (mobBtn){
        mobBtn.onclick = () => {
          closeModal();
          openMobilePanel();
        };
      }

      if (saveOptionsBtn){
        saveOptionsBtn.onclick = () => {
          state.ui.enableOptions = $("#cfg-enable-options").checked;
          state.ui.optionSendFormat = $("#cfg-option-format").value;
          state.ui.optionAction = $("#cfg-option-action")?.value === "send" ? "send" : "fill";
          saveUiState();
          const fmtLabel = ({ asterisk: "星号", quote: "引号", paren: "括号", plain: "原样" })[state.ui.optionSendFormat] || "星号";
          $("#options-status").textContent =
            `当前：${state.ui.enableOptions ? "启用" : "已关闭"}，${fmtLabel}发送`;
          toast("选项设置已保存", "ok");
          // 立即重渲染对话，让开关生效
          renderChatHistory();
        };
      }

      if (savePersonaBtn){
        savePersonaBtn.onclick = () => {
          // 用展开而不是整体替换：avatarId 是头像上传时单独写的，不能被这里抹掉
          state.ui.userPersona = {
            ...state.ui.userPersona,
            name: $("#cfg-persona-name").value.trim(),
            description: $("#cfg-persona-desc").value.trim(),
          };
          saveUiState();
          $("#persona-status").textContent =
            (state.ui.userPersona.name || state.ui.userPersona.description) ? "已配置 ✓" : "已清空";
          toast("用户角色已保存", "ok");
          renderChatHistory();
        };
      }

      /* ---- 我的头像 ---- */
      const personaPreview = $("#persona-avatar-preview");
      const refreshPersonaAvatar = async () => {
        if (!personaPreview) return;
        const id = state.ui.userPersona?.avatarId;
        if (!id){ personaPreview.innerHTML = "<span>无</span>"; return; }
        const { getAvatarUrl } = await import("./avatarManager.js");
        try {
          const url = await getAvatarUrl(id);
          personaPreview.innerHTML = url ? `<img src="${url}" alt="">` : "<span>无</span>";
        } catch { personaPreview.innerHTML = "<span>无</span>"; }
      };
      refreshPersonaAvatar();
      const personaFile = $("#file-persona-avatar");
      const pickPersonaAvatar = $("#btn-persona-avatar");
      if (pickPersonaAvatar && personaFile){
        pickPersonaAvatar.onclick = () => personaFile.click();
        personaFile.onchange = async e => {
          const file = e.target.files?.[0];
          if (!file) return;
          try {
            const { uploadAvatar, deleteAvatar } = await import("./avatarManager.js");
            const old = state.ui.userPersona?.avatarId;
            const r = await uploadAvatar(file);
            state.ui.userPersona = { ...state.ui.userPersona, avatarId: r.avatarId };
            saveUiState();
            if (old){ try { await deleteAvatar(old); } catch {} }
            await refreshPersonaAvatar();
            renderChatHistory();
            toast("头像已更新", "ok");
          } catch (err){
            toast("上传失败：" + err.message, "err");
          }
          e.target.value = "";
        };
      }
      const clearPersonaAvatar = $("#btn-persona-avatar-clear");
      if (clearPersonaAvatar){
        clearPersonaAvatar.onclick = async () => {
          const old = state.ui.userPersona?.avatarId;
          if (!old){ toast("本来就没有头像", "err"); return; }
          const { deleteAvatar } = await import("./avatarManager.js");
          try { await deleteAvatar(old); } catch {}
          state.ui.userPersona = { ...state.ui.userPersona, avatarId: null };
          saveUiState();
          await refreshPersonaAvatar();
          renderChatHistory();
          toast("已清除头像", "ok");
        };
      }

      /* ---- 外观：主题 / 头像大小 / 沉浸模式 ---- */
      const themePicker = $("#theme-picker");
      if (themePicker){
        const syncActive = () => {
          themePicker.querySelectorAll(".theme-chip").forEach(chip => {
            chip.classList.toggle("active", chip.dataset.themeId === state.ui.theme);
          });
        };
        syncActive();
        themePicker.onclick = e => {
          const chip = e.target.closest(".theme-chip");
          if (!chip) return;
          applyTheme(chip.dataset.themeId);
          saveUiState();
          syncActive();
        };
      }
      const avatarSizeSel = $("#cfg-avatar-size");
      if (avatarSizeSel){
        const pxWrap = $("#cfg-avatar-px-wrap");
        const pxInput = $("#cfg-avatar-px");
        const syncPxWrap = () => {
          if (pxWrap) pxWrap.hidden = avatarSizeSel.value !== "custom";
        };
        syncPxWrap();
        avatarSizeSel.onchange = () => {
          applyAvatarSize(avatarSizeSel.value, pxInput && pxInput.value);
          syncPxWrap();
          saveUiState();
          toast("头像大小已调整", "ok");
        };
        if (pxInput){
          pxInput.oninput = () => {
            applyAvatarSize("custom", pxInput.value);
            saveUiState();
          };
          // 失去焦点时把越界值夹回区间并回写输入框，避免界面显示 500 实际却是 160
          pxInput.onblur = () => {
            applyAvatarSize("custom", pxInput.value);
            pxInput.value = state.ui.avatarPx;
            saveUiState();
          };
        }
      }
      const avatarShapeSel = $("#cfg-avatar-shape");
      if (avatarShapeSel){
        avatarShapeSel.onchange = () => {
          applyAvatarLook(avatarShapeSel.value, state.ui.avatarFocus);
          saveUiState();
        };
      }
      const avatarFocusRange = $("#cfg-avatar-focus");
      if (avatarFocusRange){
        const valEl = $("#cfg-avatar-focus-val");
        avatarFocusRange.oninput = () => {
          applyAvatarLook(state.ui.avatarShape, avatarFocusRange.value);
          if (valEl) valEl.textContent = state.ui.avatarFocus + "%";
        };
        avatarFocusRange.onchange = () => saveUiState();
      }
      const immersiveBtn = $("#btn-immersive-from-settings");
      if (immersiveBtn){
        immersiveBtn.textContent = state.ui.immersive ? "⛶ 退出沉浸" : "⛶ 沉浸模式";
        immersiveBtn.onclick = () => {
          // 先关设置弹窗，再进沉浸 —— 否则顶栏被藏起来，弹窗还悬在上面很怪
          closeModal();
          setTimeout(() => applyImmersive(!state.ui.immersive), 80);
        };
      }

      if (archiveBtn && archiveSupported){
        archiveBtn.onclick = async () => {
          const enabled = await isArchiveEnabled();
          if (enabled) await disableArchive();
          else await enableArchive();
          closeModal();
          setTimeout(() => $("#btn-topbar-menu").click(), 100);
        };
      }

      if (exportBtn) exportBtn.onclick = async () => {
        exportBtn.disabled = true;
        const oldLabel = exportBtn.textContent;
        exportBtn.textContent = "⇓ 打包中…";
        try {
          const { exportAllDataAsync } = await import("./store.js");
          const dump = await exportAllDataAsync(msg => { exportBtn.textContent = "⇓ " + msg; });
          const blob = new Blob([JSON.stringify(dump)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "airp_backup_" + new Date().toISOString().slice(0, 10) + ".json";
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          toast(`已导出 ${state.cardsIndex.length} 张卡、${dump.avatarCount} 张立绘`, "ok");
        } catch (e) {
          toast("导出失败：" + e.message, "err");
        } finally {
          exportBtn.disabled = false;
          exportBtn.textContent = oldLabel;
        }
      };
      const importBtn = $("#btn-import-all");
      const fileImportAll = $("#file-import-all");
      if (importBtn && fileImportAll){
        importBtn.onclick = () => fileImportAll.click();
        fileImportAll.onchange = async e => {
          const f = e.target.files?.[0];
          if (!f) return;
          try {
            const text = await f.text();
            const dump = JSON.parse(text);
            const { importAllData } = await import("./store.js");
            const r = importAllData(dump, { merge: true });
            if (!r.ok){
              toast("导入失败：" + (r.error || "格式不对"), "err");
              return;
            }
            // 立绘（若有）
            let avatarN = 0;
            if (dump.avatars && typeof dump.avatars === "object"){
              try {
                const m = await import("./avatarManager.js");
                avatarN = await m.importAvatars(dump.avatars);
              } catch (err) { console.warn("立绘导入失败", err); }
            }
            const s = r.imported;
            toast(`导入成功：${s.cards} 张卡片、${s.chats} 份对话、${s.presets} 个预设、${avatarN} 张立绘`, "ok");
            setTimeout(() => location.reload(), 900);
          } catch (err){
            toast("读取文件失败：" + err.message, "err");
          }
          e.target.value = "";
        };
      }
      // 存储管理面板
      const storageBtn = $("#btn-storage-panel");
      if (storageBtn) storageBtn.onclick = async () => {
        const { openStoragePanel } = await import("./ui/storagePanel.js");
        await openStoragePanel(openModal, closeModal);
      };

      // 恢复出厂预设（把删掉的 preset_default / preset_novel 重新拉回来）
      const restoreBtn = $("#btn-restore-factory");
      if (restoreBtn) restoreBtn.onclick = async () => {
        restoreBtn.disabled = true;
        try {
          for (const id of ["preset_default", "preset_novel"]){
            unmarkFactoryPresetDeleted(id);
          }
          // 直接调用启动时的注册逻辑，重新 fetch data/presets/*.json
          const { listPresets, setActivePreset } = await import("./presetManager.js");
          await ensureDefaultPreset();
          const { renderPresetPanel, renderPresetSelect } = await import("./ui/presetPanel.js");
          renderPresetPanel();
          renderPresetSelect();
          toast(`已恢复出厂预设，当前共 ${listPresets().length} 个`, "ok");
        } catch (e){
          toast("恢复失败：" + e.message, "err");
        } finally {
          restoreBtn.disabled = false;
        }
      };

      if (clearBtn) clearBtn.onclick = () => {
        closeModal();
        clearAllData();
      };
    }, 0);
  };

  // 左栏"新建卡片"按钮 → 打开卡片编辑器
  $("#btn-new-card").onclick = () => openCardEditor();
}

/* ============== TTS 设置区块 ============== */
async function renderTtsSettings(){
  const root = $("#tts-cfg-root");
  if (!root) return;
  const { loadTtsCfg, saveTtsCfg, listBrowserVoices, testSpeak, listQwenVoices, probeQwen } =
    await import("./tts.js");
  const cfg = loadTtsCfg();

  root.innerHTML = `
    <select id="tts-provider" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
      <option value="browser" ${cfg.provider === "browser" ? "selected" : ""}>🌐 浏览器内置（免费零配置）</option>
    </select>
    <div id="tts-detail"></div>
    <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
      <span style="font-size:12px;color:var(--ink-dim);white-space:nowrap;flex-shrink:0">朗读范围</span>
      <select id="tts-mode" style="flex:1;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <option value="all" ${cfg.ttsMode !== "dialogue" ? "selected" : ""}>整段读（旁白也念出来）</option>
        <option value="dialogue" ${cfg.ttsMode === "dialogue" ? "selected" : ""}>只读对白（跳过 \*旁白\*，按字数留停顿）</option>
      </select>
    </div>
    <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
      <label style="display:flex;align-items:center;gap:4px;font-size:12px;color:var(--ink-dim);cursor:pointer;white-space:nowrap;flex-shrink:0">
        <input type="checkbox" id="tts-auto-read" ${cfg.autoRead ? "checked" : ""}>
        <span>新消息自动朗读</span>
      </label>
      <button class="btn-mini" id="btn-tts-test" style="margin-left:auto">▶ 测试朗读</button>
      <button class="btn-mini" id="btn-tts-save">保存</button>
    </div>
  `;

  // 读 sidecar 的音色列表（voices/*.wav）；连不上就把已保存的音色名挂回去，
  // 否则下拉被清空后一保存就把用户配好的音色抹掉了
  async function fillQwenVoices(){
    const sel = $("#tts-qwen-voice");
    const status = $("#tts-qwen-status");
    if (!sel) return;
    // 防「旧缓存」：listQwenVoices 是本版新增的导出，页面缓存了旧 tts.js 时它不存在。
    // 不拦的话会抛 TypeError 被下面的 catch 吃掉，提示成"服务没启动"，指错方向。
    if (typeof listQwenVoices !== "function"){
      if (status) status.textContent = "页面是旧缓存，请按 Ctrl+Shift+R 强制刷新";
      return;
    }
    const url = $("#tts-qwen-url")?.value.trim() || cfg.qwenUrl;
    try {
      const voices = await listQwenVoices(url);
      const want = cfg.qwenVoice || "default";
      const custom = voices.filter(v => v !== "default");
      sel.innerHTML = `<option value="default">（模型默认音色）</option>` +
        custom.map(v => `<option value="${v}" ${v === want ? "selected" : ""}>${v}</option>`).join("");
      if (status) status.textContent = custom.length
        ? `已连接 · ${custom.length} 个自定义音色`
        : "已连接 · 无自定义音色（用模型默认）";
    } catch {
      sel.innerHTML = `<option value="default">（模型默认音色）</option>`;
      if (cfg.qwenVoice && cfg.qwenVoice !== "default"){
        sel.insertAdjacentHTML("beforeend",
          `<option value="${cfg.qwenVoice}" selected>${cfg.qwenVoice}（未验证）</option>`);
      }
      if (status) status.textContent = "未连接（服务没启动？）";
    }
  }

  function renderDetail(){
    const provider = $("#tts-provider").value;
    const detail = $("#tts-detail");
    if (!detail) return;
    if (provider === "browser"){
      const voices = listBrowserVoices();
      const zhVoices = voices.filter(v => v.lang.startsWith("zh"));
      detail.innerHTML = `
        <select id="tts-browser-voice" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
          <option value="">（默认声音）</option>
          ${zhVoices.map(v => `<option value="${v.name}" ${cfg.browserVoice === v.name ? "selected" : ""}>${v.name} (${v.lang})</option>`).join("")}
        </select>
        <div style="display:flex;gap:8px;font-size:12px;color:var(--ink-dim)">
          <label>语速 <input type="number" id="tts-rate" min="0.5" max="2" step="0.1" value="${cfg.browserRate}" style="width:60px;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:2px 6px;color:var(--ink)"></label>
          <label>音调 <input type="number" id="tts-pitch" min="0" max="2" step="0.1" value="${cfg.browserPitch}" style="width:60px;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:2px 6px;color:var(--ink)"></label>
        </div>
      `;
    } else if (provider === "qwen"){
      detail.innerHTML = `
        <input type="text" id="tts-qwen-url" placeholder="http://127.0.0.1:8000" value="${cfg.qwenUrl}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <div style="display:flex;gap:6px;align-items:center">
          <select id="tts-qwen-voice" style="flex:1;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
            <option value="default">（模型默认音色）</option>
          </select>
          <button class="btn-mini" id="btn-tts-qwen-refresh" title="重新读取 voices 目录">⟳ 刷新音色</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;font-size:12px;color:var(--ink-dim)">
          <label>语速 <input type="number" id="tts-qwen-speed" min="0.5" max="2" step="0.1" value="${cfg.qwenSpeed}" style="width:60px;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:2px 6px;color:var(--ink)"></label>
          <button class="btn-mini" id="btn-tts-qwen-probe">测试连接</button>
          <span id="tts-qwen-status" style="font-size:11px"></span>
        </div>
        <label class="ov-chk" style="font-size:12px;color:var(--ink-dim)">
          <input type="checkbox" id="tts-qwen-server-cache" ${cfg.qwenServerCache !== false ? "checked" : ""}>
          音频缓存放服务端磁盘（cache/ 目录，可当普通文件播放和清理）
        </label>
        <div class="tip" style="font-size:11px;line-height:1.7">
          先用 <code>启动-airp-TTS.bat</code> 启动服务（在 <code>D:\\AI\\Audio\\airp-tts\\</code>）。<br>
          · 纯 CPU 模式：不占显存，约 1.9 倍速合成，点朗读后约 10 秒出第一声<br>
          · <code>启动-airp-TTS.bat gpu</code>：约 4.95 倍速，但多吃约 1.5G 显存<br>
          · 换音色：把 5~20 秒干净人声的 wav 丢进 <code>airp-tts\\voices\\</code>，文件名即音色名
        </div>
      `;
      fillQwenVoices();
      const urlInput = $("#tts-qwen-url");
      if (urlInput) urlInput.onchange = fillQwenVoices;
      const btnRefresh = $("#btn-tts-qwen-refresh");
      if (btnRefresh) btnRefresh.onclick = fillQwenVoices;
      const btnProbe = $("#btn-tts-qwen-probe");
      if (btnProbe) btnProbe.onclick = async () => {
        const status = $("#tts-qwen-status");
        // 同上：probeQwen 缺失只会得到 "probeQwen is not a function" 这种天书
        if (typeof probeQwen !== "function"){
          if (status) status.textContent = "页面是旧缓存，请按 Ctrl+Shift+R 强制刷新";
          return;
        }
        if (status) status.textContent = "探测中…";
        try {
          const h = await probeQwen($("#tts-qwen-url")?.value.trim() || cfg.qwenUrl);
          const n = (h.voices || []).length;
          if (status) status.textContent =
            `OK · ${h.model || "?"} · ${Number(h.ngl) > 0 ? "GPU" : "CPU"} · ${n} 个自定义音色`;
        } catch (e){
          if (status) status.textContent = "连不上：" + String(e?.message || e).slice(0, 40);
        }
      };
    } else if (provider === "openai"){
      detail.innerHTML = `
        <input type="text" id="tts-openai-base" placeholder="https://api.openai.com/v1 或 https://api.siliconflow.cn/v1" value="${cfg.openaiBase}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <input type="password" id="tts-openai-key" placeholder="API Key" value="${cfg.openaiKey}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <div style="display:flex;gap:6px">
          <input type="text" id="tts-openai-model" placeholder="tts-1" value="${cfg.openaiModel}" style="flex:1;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
          <input type="text" id="tts-openai-voice" placeholder="alloy" value="${cfg.openaiVoice}" style="flex:1;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        </div>
      `;
    } else if (provider === "local"){
      detail.innerHTML = `
        <input type="text" id="tts-local-url" placeholder="http://127.0.0.1:9880 (GPT-SoVITS / edge-tts 等)" value="${cfg.localUrl}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <div class="tip" style="font-size:11px">端点需兼容 OpenAI /v1/audio/speech 协议</div>
      `;
    }
  }
  renderDetail();
  $("#tts-provider").onchange = renderDetail;

  $("#btn-tts-save").onclick = () => {
    const provider = $("#tts-provider").value;
    const newCfg = loadTtsCfg();
    newCfg.provider = provider;
    newCfg.autoRead = $("#tts-auto-read").checked;
    newCfg.ttsMode = $("#tts-mode")?.value === "dialogue" ? "dialogue" : "all";
    if (provider === "browser"){
      newCfg.browserVoice = $("#tts-browser-voice")?.value || "";
      newCfg.browserRate = parseFloat($("#tts-rate")?.value) || 1.0;
      newCfg.browserPitch = parseFloat($("#tts-pitch")?.value) || 1.0;
    } else if (provider === "qwen"){
      newCfg.qwenUrl = $("#tts-qwen-url")?.value.trim() || "http://127.0.0.1:8000";
      newCfg.qwenVoice = $("#tts-qwen-voice")?.value || "default";
      newCfg.qwenSpeed = Math.min(3, Math.max(0.5, parseFloat($("#tts-qwen-speed")?.value) || 1.0));
      newCfg.qwenServerCache = $("#tts-qwen-server-cache")?.checked !== false;
    } else if (provider === "openai"){
      newCfg.openaiBase = $("#tts-openai-base")?.value.trim() || "";
      newCfg.openaiKey = $("#tts-openai-key")?.value.trim() || "";
      newCfg.openaiModel = $("#tts-openai-model")?.value.trim() || "tts-1";
      newCfg.openaiVoice = $("#tts-openai-voice")?.value.trim() || "alloy";
    } else if (provider === "local"){
      newCfg.localUrl = $("#tts-local-url")?.value.trim() || "";
    }
    saveTtsCfg(newCfg);
    toast("TTS 配置已保存", "ok");
  };
  $("#btn-tts-test").onclick = async () => {
    $("#btn-tts-save").click(); // 先保存
    await testSpeak();
  };
}

/* ============== 图像生成设置区块 ============== */
async function renderImageSettings(){
  const root = $("#img-cfg-root");
  if (!root) return;
  const { loadImageCfg, saveImageCfg } = await import("./imageGen.js");
  const cfg = loadImageCfg();

  root.innerHTML = `
    <select id="img-provider" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
      <option value="" ${!cfg.provider ? "selected" : ""}>（未启用）</option>
      <option value="openai" ${cfg.provider === "openai" ? "selected" : ""}>☁️ OpenAI DALL-E / SiliconFlow</option>
      <option value="sd" ${cfg.provider === "sd" ? "selected" : ""}>🏠 Stable Diffusion WebUI</option>
      <option value="comfy" ${cfg.provider === "comfy" ? "selected" : ""}>🏠 ComfyUI</option>
    </select>
    <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
      <span style="font-size:11.5px;color:var(--ink-faint);white-space:nowrap">发出前</span>
      <select id="img-review-mode" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink);flex:1">
        <option value="ask" ${(cfg.imgReview || "ask") === "ask" ? "selected" : ""}>先给我看一眼提示词，改完再发送（推荐）</option>
        <option value="auto" ${cfg.imgReview === "auto" ? "selected" : ""}>直接生成，别烦我</option>
      </select>
    </div>
    <div class="tip" style="font-size:11px">
      选第一项时，点 🎨 会先弹出提示词给你改（也能只复制出来贴到别的工具），确认后才真正跑显卡。
    </div>
    <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
      <span style="font-size:11.5px;color:var(--ink-faint);white-space:nowrap">提示词</span>
      <select id="img-prompt-mode" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink);flex:1">
        <option value="auto" ${(cfg.imgPromptMode || "auto") === "auto" ? "selected" : ""}>自动（推荐：本地词典够用就用词典，不够才请 AI）</option>
        <option value="raw" ${cfg.imgPromptMode === "raw" ? "selected" : ""}>只用本地词典（不依赖任何模型，最快）</option>
        <option value="llm" ${cfg.imgPromptMode === "llm" ? "selected" : ""}>一律先用 AI 转成英文 tag（需要本地模型开着）</option>
      </select>
    </div>
    <div class="tip" style="font-size:11px">
      <b>本地词典</b>：内置 170+ 条中英对照（发色/瞳色/发型/服装/配饰/表情/姿势/场景/光照/画风），
      从角色卡和当前剧情里认出画面线索，按 CLIP 的注意力顺序拼成 tag。零请求、零显存、断网也能用。<br>
      <b>AI 转写</b>：走本地 llama-server，效果更自由，但<b>模型没开时会失败并自动退回词典</b>。
      自动档在词典认出 6 条以上时不会去调模型 —— 白等十几秒换个说法而已。
    </div>
    <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
      <span style="font-size:11.5px;color:var(--ink-faint);white-space:nowrap">构图</span>
      <select id="img-shot" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink);flex:1">
        <option value="auto" ${(cfg.imgShot || "auto") === "auto" ? "selected" : ""}>自动（按剧情猜：躺/坐/站→全身，闲聊→七分身）</option>
        <option value="full" ${cfg.imgShot === "full" ? "selected" : ""}>全身（连脚一起画）</option>
        <option value="cowboy" ${cfg.imgShot === "cowboy" ? "selected" : ""}>七分身（腰以上到膝盖）</option>
        <option value="upper" ${cfg.imgShot === "upper" ? "selected" : ""}>半身（腰以上）</option>
        <option value="close" ${cfg.imgShot === "close" ? "selected" : ""}>特写（只画头肩）</option>
      </select>
    </div>
    <div class="tip" style="font-size:11px">
      这一项是「只画出一只手 / 一段身体」的克星。不指定景别时，模型看到一堆身体部位词会自己决定"凑近拍"，
      于是给你一只手。自动档多数情况下够用，画面稳定了就别动它。
    </div>
    <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
      <span style="font-size:11.5px;color:var(--ink-faint);white-space:nowrap">插图</span>
      <select id="img-collapse" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink);flex:1">
        <option value="off" ${(cfg.imgCollapse || "off") === "off" ? "selected" : ""}>直接铺开整张图（默认，画完就能看）</option>
        <option value="on" ${cfg.imgCollapse === "on" ? "selected" : ""}>生成后自动收成一条（聊天不被大图撑散）</option>
      </select>
    </div>
    <div class="tip" style="font-size:11px">
      只影响"新生成的图怎么显示"。每张图下面都有「收起 / 展开」按钮，单张随时切换，手动改过的状态会被记住。
      想一次性处理旧图：右栏 📷 画廊 → 全部折叠 / 全部展开。
    </div>
    <div id="img-detail"></div>
    <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:4px">
      <button class="btn-mini" id="btn-img-save">保存</button>
    </div>
  `;

  function renderDetail(){
    const provider = $("#img-provider").value;
    const detail = $("#img-detail");
    if (!detail) return;
    if (provider === "openai"){
      detail.innerHTML = `
        <input type="text" id="img-openai-base" placeholder="https://api.openai.com/v1 或 https://api.siliconflow.cn/v1" value="${cfg.openaiBase}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <input type="password" id="img-openai-key" placeholder="API Key" value="${cfg.openaiKey}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <input type="text" id="img-openai-model" placeholder="dall-e-3 或 Kwai-Kolors/Kolors" value="${cfg.openaiModel}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <select id="img-openai-size" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
          <option value="1024x1024" ${cfg.openaiSize === "1024x1024" ? "selected" : ""}>1024×1024（方图）</option>
          <option value="1792x1024" ${cfg.openaiSize === "1792x1024" ? "selected" : ""}>1792×1024（横图）</option>
          <option value="1024x1792" ${cfg.openaiSize === "1024x1792" ? "selected" : ""}>1024×1792（竖图）</option>
        </select>
      `;
    } else if (provider === "sd"){
      detail.innerHTML = `
        <input type="text" id="img-sd-url" placeholder="http://127.0.0.1:7860" value="${cfg.sdUrl}" style="background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink)">
        <div class="tip" style="font-size:11px">SD WebUI 需启动时加 --api 参数</div>
      `;
    } else if (provider === "comfy"){
      const inp = "background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px;color:var(--ink);width:100%";
      const isWf = (cfg.comfyMode || "basic") === "workflow";
      const ov = cfg.comfyOverride || {};
      detail.innerHTML = `
        <div style="display:flex;gap:6px;align-items:center">
          <input type="text" id="img-comfy-url" placeholder="http://127.0.0.1:8188" value="${cfg.comfyUrl || "http://127.0.0.1:8188"}" style="${inp}">
          <button class="btn-mini" id="btn-comfy-ping" style="white-space:nowrap">测试</button>
          <button class="btn-mini" id="btn-comfy-pull" style="white-space:nowrap">拉取模型</button>
        </div>
        <div class="tip" id="comfy-status" style="font-size:11px">ComfyUI 需带 <code>--enable-cors-header "*"</code> 启动，否则浏览器会拦跨域请求</div>
        <div id="comfy-models"></div>

        <div style="display:flex;gap:6px;align-items:center;margin-top:2px">
          <span style="font-size:11.5px;color:var(--ink-faint);white-space:nowrap">出图方式</span>
          <select id="img-comfy-mode" style="${inp}">
            <option value="basic" ${!isWf ? "selected" : ""}>内置最简图（只能加载 checkpoints 里的模型）</option>
            <option value="workflow" ${isWf ? "selected" : ""}>用我搭好的工作流（flux / qwen-image / z-image 必须走这条）</option>
          </select>
        </div>

        <div id="comfy-basic-panel" ${isWf ? "hidden" : ""}>
          <div style="display:flex;gap:6px;align-items:center">
            <span style="font-size:11.5px;color:var(--ink-faint);white-space:nowrap">模型</span>
            <select id="img-comfy-ckpt" style="${inp}">
              <option value="">（自动选第一个）</option>
              ${cfg.comfyCkpt ? `<option value="${cfg.comfyCkpt}" selected>${cfg.comfyCkpt}</option>` : ""}
            </select>
          </div>
          <div class="tip" style="font-size:11px">这是 Load Checkpoint 节点，只认 models/checkpoints/。unet 与 diffusion_models 里的模型物理上加载不了 —— 那些请用上面的「工作流」方式。</div>
        </div>

        <div id="comfy-wf-panel" ${isWf ? "" : "hidden"}>
          <div style="display:flex;gap:6px;align-items:center">
            <select id="img-comfy-wf" style="${inp}"></select>
            <button class="btn-mini" id="btn-wf-import" style="white-space:nowrap">导入…</button>
            <button class="btn-mini" id="btn-wf-del" style="white-space:nowrap">删除</button>
          </div>
          <div id="comfy-wf-info" class="tip" style="font-size:11px">选一张已导入的工作流。</div>
          <div class="tip" style="font-size:11px">
            默认只注入「提示词 + 随机种子」，步数 / CFG / 尺寸一律保持你工作流里的原值 ——
            带 4 步加速 LoRA 的图，步数被改成 24 就白跑了。要覆盖再勾下面。
          </div>
          <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px;align-items:center">
            <label class="ov-chk"><input type="checkbox" id="ov-steps" ${ov.steps ? "checked" : ""}><span>覆盖步数</span></label>
            <label class="ov-chk"><input type="checkbox" id="ov-cfg" ${ov.cfg ? "checked" : ""}><span>覆盖 CFG</span></label>
            <label class="ov-chk"><input type="checkbox" id="ov-size" ${ov.size ? "checked" : ""}><span>覆盖尺寸</span></label>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px">
          <select id="img-comfy-size" style="${inp}">
            ${["512x768","832x1216","1024x1024","768x1344","1216x832"].map(s =>
              `<option value="${s}" ${cfg.comfySize === s ? "selected" : ""}>${s.replace("x","×")}</option>`).join("")}
          </select>
          <input type="number" id="img-comfy-steps" min="1" max="80" value="${cfg.comfySteps || 24}" placeholder="步数" style="${inp}">
          <input type="number" id="img-comfy-cfg" min="1" max="30" step="0.5" value="${cfg.comfyCfg || 7}" placeholder="CFG" style="${inp}">
        </div>
        <div class="tip" style="font-size:11px">
          尺寸必须和底模匹配：SD1.5 系用 512×768；SDXL / Flux / qwen-image 用 832×1216 起。
          给 SDXL 喂 512 宽会明显发糊、人脸容易崩 —— 模型不会报错，只是画得难看。
        </div>
        <input type="text" id="img-comfy-neg" placeholder="负面提示词" value="${(cfg.comfyNegative || "").replace(/"/g,"&quot;")}" style="${inp}">
        <label class="ov-chk" style="display:flex;align-items:center;gap:6px;margin-top:8px;font-size:12.5px;color:var(--ink-dim)">
          <input type="checkbox" id="img-comfy-free" ${cfg.comfyFreeAfter !== false ? "checked" : ""}>
          出完图就让 ComfyUI 交出显存（和本地大模型同时跑时打开）
        </label>
        <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
          <span id="img-vram" style="font-size:11.5px;color:var(--ink-faint);flex:1">显存：点右边查一下</span>
          <button class="btn-mini" id="btn-vram">查看</button>
          <button class="btn-mini" id="btn-free-now">立即释放</button>
        </div>
        <div class="tip" style="font-size:11px">
          ComfyUI 画完不会主动放手，会一直攥着 7~12GB。llama-server 想重新加载模型时就会
          <b>out of memory</b> —— 这就是"两只一起开，视频/图莫名失败"的常见原因。
          勾上上面的选项，每张图画完自动释放；代价是连着出图时每次要重新加载模型（z-image 几秒，flux 半分钟）。
        </div>
      `;

      // ---- 模式切换 ----
      $("#img-comfy-mode").onchange = () => {
        const wf = $("#img-comfy-mode").value === "workflow";
        $("#comfy-basic-panel").hidden = wf;
        $("#comfy-wf-panel").hidden = !wf;
      };

      // ---- 显存：看一眼 / 立刻让位 ----
      const gb = n => (n / 1073741824).toFixed(1);
      const curComfy = () => ({ comfyUrl: ($("#img-comfy-url")?.value || "").trim() || "http://127.0.0.1:8188" });
      if ($("#btn-vram")) $("#btn-vram").onclick = async () => {
        const el = $("#img-vram");
        el.textContent = "查询中…";
        const m = await import("./imageGen.js");
        const v = await m.comfyVram(curComfy());
        if (!v){ el.textContent = "查不到：ComfyUI 没启动，或者地址不对"; return; }
        el.textContent = `空闲 ${gb(v.free)} / 共 ${gb(v.total)} GB　ComfyUI 占 ${gb(v.torch)} GB`;
      };
      if ($("#btn-free-now")) $("#btn-free-now").onclick = async () => {
        const m = await import("./imageGen.js");
        const ok = await m.comfyFree(curComfy());
        if (!ok){ toast("释放失败：ComfyUI 没响应", "err"); return; }
        toast("已让 ComfyUI 交出显存", "ok");
        const el = $("#img-vram");
        if (el) el.textContent = "已释放，可再点「查看」确认";
      };

      // ---- 工作流列表 ----
      const refreshWfList = async () => {
        const m = await import("./comfyWorkflow.js");
        const sel = $("#img-comfy-wf");
        const info = $("#comfy-wf-info");
        if (!sel) return;
        let list = [];
        try { list = await m.listWorkflows(); } catch (e){ console.warn(e); }
        if (!list.length){
          sel.innerHTML = `<option value="">（还没有导入过工作流）</option>`;
          info.textContent = "点「导入…」把你在 ComfyUI 里调好的图导进来。支持：粘贴 API JSON、选 .json 文件、选 ComfyUI 出的 PNG（元数据里带图），或直接从最近跑过的任务里挑一个。";
          return;
        }
        sel.innerHTML = list.map(w => {
          const sub = m.describeWorkflow(w.graph);
          return `<option value="${w.id}" ${cfg.comfyWorkflowId === w.id ? "selected" : ""}>${esc(w.name)}${sub ? " · " + esc(sub) : ""}</option>`;
        }).join("");
        const cur = list.find(w => w.id === sel.value) || list[0];
        if (cur){
          info.innerHTML = `默认值：${esc(m.describeWorkflow(cur.graph) || "—")}` +
            (cur.warnings && cur.warnings.length
              ? `<br><span style="color:var(--gold)">⚠ ${esc(cur.warnings.join("；"))}</span>`
              : "");
        }
      };
      refreshWfList();

      $("#btn-wf-del").onclick = async () => {
        const id = $("#img-comfy-wf").value;
        if (!id){ toast("没有可删的工作流", "err"); return; }
        if (!confirm("删除这个工作流模板？（不影响 ComfyUI 里的原文件）")) return;
        const m = await import("./comfyWorkflow.js");
        await m.deleteWorkflow(id);
        toast("已删除", "ok");
        refreshWfList();
      };

      $("#btn-wf-import").onclick = async () => {
        const url = $("#img-comfy-url").value.trim();
        const { openWorkflowImport } = await import("./ui/comfyImport.js");
        openWorkflowImport({ comfyUrl: url }, async (saved) => {
          cfg.comfyWorkflowId = saved.id;
          cfg.comfyMode = "workflow";
          $("#img-comfy-mode").value = "workflow";
          $("#comfy-basic-panel").hidden = true;
          $("#comfy-wf-panel").hidden = false;
          await refreshWfList();
          $("#img-comfy-wf").value = saved.id;
          toast(`已导入「${saved.name}」`, "ok");
        });
      };

      // ---- 测试连通性 ----
      $("#btn-comfy-ping").onclick = async () => {
        const st = $("#comfy-status");
        st.textContent = "连接中…";
        try {
          const m = await import("./imageGen.js");
          const info = await m.comfyPing({ comfyUrl: $("#img-comfy-url").value.trim() });
          st.innerHTML = `✅ ComfyUI ${info.comfyVersion} · ${info.devices.map(d => d.name + (d.vram ? " " + d.vram : "")).join(", ") || "无设备信息"}`;
          st.style.color = "var(--teal)";
        } catch (e){
          st.textContent = "❌ " + String(e.message).replace(/\n/g, " ");
          st.style.color = "var(--red)";
        }
      };

      // ---- 拉取全部模型 ----
      $("#btn-comfy-pull").onclick = async () => {
        const st = $("#comfy-status");
        const sel = $("#img-comfy-ckpt");
        st.textContent = "拉取模型列表…";
        try {
          const m = await import("./imageGen.js");
          const o = await m.comfyListOptions({ comfyUrl: $("#img-comfy-url").value.trim() });
          const cur = sel.value;
          sel.innerHTML = `<option value="">（自动选第一个）</option>` +
            o.checkpoints.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
          if (cur && o.checkpoints.includes(cur)) sel.value = cur;
          const box = $("#comfy-models");
          if (box){
            const row = (label, arr) => arr.length
              ? `<div><b>${label}（${arr.length}）</b>：${esc(arr.slice(0, 8).join("、"))}${arr.length > 8 ? " …" : ""}</div>`
              : `<div style="opacity:.55"><b>${label}</b>：无</div>`;
            box.innerHTML = `<div class="comfy-models-box">
              ${row("checkpoints", o.checkpoints)}
              ${row("unet / diffusion_models", o.unets)}
              ${row("text encoders", o.clips)}
              ${row("vae", o.vaes)}
              ${row("lora", o.loras)}
            </div>`;
          }
          const total = o.checkpoints.length + o.unets.length;
          st.textContent = `✅ 找到 ${total} 个模型（checkpoints ${o.checkpoints.length} · unet ${o.unets.length}）`;
          st.style.color = "var(--teal)";
          if (!o.checkpoints.length && o.unets.length){
            st.textContent += "　→ 这里没有 checkpoint，请把出图方式改成「用我搭好的工作流」";
            st.style.color = "var(--gold)";
          }
        } catch (e){
          st.textContent = "❌ " + String(e.message).replace(/\n/g, " ");
          st.style.color = "var(--red)";
        }
      };
    } else {
      detail.innerHTML = "";
    }
  }
  renderDetail();
  $("#img-provider").onchange = renderDetail;

  $("#btn-img-save").onclick = () => {
    const provider = $("#img-provider").value;
    const newCfg = loadImageCfg();
    newCfg.provider = provider;
    {
      const pm = $("#img-prompt-mode")?.value;
      newCfg.imgPromptMode = ["auto", "raw", "llm"].includes(pm) ? pm : "auto";
      const sh = $("#img-shot")?.value;
      newCfg.imgShot = ["auto", "full", "cowboy", "upper", "close"].includes(sh) ? sh : "auto";
    }
    newCfg.imgReview = $("#img-review-mode")?.value === "auto" ? "auto" : "ask";
    {
      // 元素不存在时不要把默认值写回去（用户可能只是改了别的项）
      const cs = $("#img-collapse");
      if (cs) newCfg.imgCollapse = cs.value === "on" ? "on" : "off";
    }
    if (provider === "openai"){
      newCfg.openaiBase = $("#img-openai-base")?.value.trim() || "";
      newCfg.openaiKey = $("#img-openai-key")?.value.trim() || "";
      newCfg.openaiModel = $("#img-openai-model")?.value.trim() || "dall-e-3";
      newCfg.openaiSize = $("#img-openai-size")?.value || "1024x1024";
    } else if (provider === "sd"){
      newCfg.sdUrl = $("#img-sd-url")?.value.trim() || "";
    } else if (provider === "comfy"){
      newCfg.comfyUrl = $("#img-comfy-url")?.value.trim() || "http://127.0.0.1:8188";
      newCfg.comfyCkpt = $("#img-comfy-ckpt")?.value || "";
      newCfg.comfySize = $("#img-comfy-size")?.value || "832x1216";
      newCfg.comfySteps = parseInt($("#img-comfy-steps")?.value) || 24;
      newCfg.comfyCfg = parseFloat($("#img-comfy-cfg")?.value) || 7;
      newCfg.comfyNegative = $("#img-comfy-neg")?.value.trim() ?? newCfg.comfyNegative;
      newCfg.comfyMode = $("#img-comfy-mode")?.value === "workflow" ? "workflow" : "basic";
      newCfg.comfyWorkflowId = $("#img-comfy-wf")?.value || "";
      {
        const fchk = $("#img-comfy-free");
        if (fchk) newCfg.comfyFreeAfter = !!fchk.checked;
      }
      newCfg.comfyOverride = {
        steps: !!$("#ov-steps")?.checked,
        cfg: !!$("#ov-cfg")?.checked,
        size: !!$("#ov-size")?.checked,
      };
      if (newCfg.comfyMode === "workflow" && !newCfg.comfyWorkflowId){
        toast("还没导入工作流，出图方式先按「内置最简图」保存", "warn");
        newCfg.comfyMode = "basic";
      }
    }
    saveImageCfg(newCfg);
    toast("图像生成配置已保存", "ok");
  };
}

/* ============== 右栏 tab 切换 ============== */
function renderRightTab(tab){
  if (tab === "lore") renderLorePanel();
  else if (tab === "preset") renderPresetPanel();
  else if (tab === "avatar") renderAvatarPanel();
  else if (tab === "note") renderNotePanel();
  else if (tab === "qr") renderQrPanel();
  else if (tab === "bg") renderBgPanel();
  else if (tab === "gallery") renderGalleryPanel();
  else if (tab === "sprite") renderSpritePanel();
  else if (tab === "bgm") renderBgmPanel();
  else if (tab === "story") renderStoryPanel();
  else if (tab === "aide") loadAidePanel();
}

/* AI 助手整块（12.8 KB + agentActions 19.9 KB）只在点开时才下载：
 * 睡前聊天基本不用它，没必要为首屏买单。 */
let _aideLoading = false;
function loadAidePanel(){
  if (_aideLoading) return;
  _aideLoading = true;
  import("./ui/aidePanel.js")
    .then(m => { if (typeof m.renderAidePanel === "function") m.renderAidePanel(); })
    .catch(e => { _aideLoading = false; console.warn("[airp] AI 助手面板加载失败", e); });
}

function bindRightTabs(){
  $$(".right-tab").forEach(btn => {
    btn.onclick = () => {
      const tab = btn.dataset.tab;
      state.ui.rightTab = tab;
      saveUiState();
      $$(".right-tab").forEach(b => b.classList.toggle("active", b === btn));
      $$(".right-pane").forEach(p => p.classList.toggle("active", p.id === "pane-" + tab));
      renderRightTab(tab);
      document.dispatchEvent(new CustomEvent("airp:right-tab-changed", { detail: { tab } }));
    };
  });
}

/* ============== 启动 ============== */
async function boot(){
  console.log("[airp] 启动…");

  // 1. 状态恢复
  initStore();
  await ensureDefaultPreset();

  // 2. 挂载全局（modal.js 的 openApiModal 依赖）
  window.__airp = { state };

  // 3. 顶栏
  bindTopbar();
  updateApiStatus();
  applyTheme(state.ui.theme || "dark");
  bindThemeToggle();
  // 外观偏好：头像档位 + 沉浸模式（都在 body 上落 class/属性，纯 CSS 生效）
  applyAvatarSize(state.ui.avatarSize || "m", state.ui.avatarPx);
  applyAvatarLook(state.ui.avatarShape, state.ui.avatarFocus);
  ensureImmersiveChrome();
  if (state.ui.immersive) applyImmersive(true);
  bindImmersive();
  bindMobileShell();
  // 上下文上限：本地走 /props 探测、在线按模型名估；拿不到就只显示用量
  refreshCtxLimit(true).then(() => refreshTokenEst());

  // 4. 右栏 tab
  bindRightTabs();

  // 5. 各模块
  renderCardList();
  bindCardImport();
  bindCardFilter();
  renderPresetSelect();
  bindPresetSelect();
  renderPresetPanel();
  bindLorePanel();
  bindAvatarPanel();
  bindChatView();

  // 背景音乐：先恢复开关状态，再尝试播放（被拦就等第一次点击）
  import("./bgm.js").then(m => {
    m.initBgm();
    const b = $("#btn-bgm");
    if (b && !m.loadBgmCfg().enabled){
      b.textContent = "🔇";
      b.style.opacity = ".5";
    }
  }).catch(() => {});

  // 卡片变化（新建/编辑/删除后刷新左栏）
  document.addEventListener("airp:cards-updated", () => {
    renderCardList();
  });

  // 6. 恢复上次会话
  if (state.ui.activeCardId){
    // 校验卡还在
    const exists = state.cardsIndex.some(c => c.id === state.ui.activeCardId);
    if (exists){
      activateCard(state.ui.activeCardId);
    } else {
      state.ui.activeCardId = null;
      saveUiState();
    }
  }

  // 7. 根据当前 tab 渲染初始右栏
  const tab = state.ui.rightTab || "lore";
  $$(".right-tab").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".right-pane").forEach(p => p.classList.toggle("active", p.id === "pane-" + tab));
  renderRightTab(tab);

  // 8. 初始渲染快捷回复条和背景（如果已有激活卡）
  if (state.session.cardId){
    renderQuickRepliesBar();
    refreshChatBg();
  }

  // 卡片变化时也要刷新面板（包括新建的 5 个 panel）
  document.addEventListener("airp:card-changed", () => {
    renderRightTab(state.ui.rightTab || "lore");
  });

  console.log("[airp] 启动完成", {
    cards: state.cardsIndex.length,
    presets: Object.keys(state.presets).length,
    apiConfigured: hasApi(),
  });

  // 调试 / 自检入口：?lan=1 直接打手机访问页，?api=1 直接打 API 配置
  // （只在 URL 带参时生效，正常使用不受影响）
  if (/[?&]lan=1/.test(location.search)){
    setTimeout(() => openMobilePanel(), 300);
  } else if (/[?&]api=1/.test(location.search)){
    setTimeout(() => openApiModal(), 300);
  }
}

// DOM ready
if (document.readyState === "loading"){
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
