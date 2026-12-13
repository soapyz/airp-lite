// utils.js - 通用工具
export const $ = s => document.querySelector(s);
export const $$ = s => Array.from(document.querySelectorAll(s));
export const delay = ms => new Promise(r => setTimeout(r, ms));

export function esc(s){
  return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export function toast(msg, kind){
  const wrap = $("#toast-wrap");
  if (!wrap) return;
  const el = document.createElement("div");
  el.className = "toast" + (kind ? " " + kind : "");
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

/**
 * 带一个操作按钮的提示条 —— 「分支/重写后撤销」这种需要反悔窗口的场景用。
 * 返回 dismiss()，调用方想提前关掉也行。
 */
export function toastAction(msg, label, onAction, ms = 10000){
  const wrap = $("#toast-wrap");
  if (!wrap) return () => {};
  const el = document.createElement("div");
  el.className = "toast action";
  const span = document.createElement("span");
  span.textContent = msg;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "toast-btn";
  btn.textContent = label;
  el.append(span, btn);
  wrap.appendChild(el);
  let done = false;
  const close = () => { if (!done){ done = true; el.remove(); } };
  btn.onclick = () => {
    close();
    try { onAction?.(); } catch (e){ console.warn("[toastAction]", e); }
  };
  setTimeout(close, ms);
  return close;
}

// 粗算 token
// 中文：约 1 字 ≈ 0.6~0.7 token；英文：约 4 字符 ≈ 1 token。
// 以前统一用 length/2，对英文会虚高 2 倍以上（导致状态栏数字吓人、误判上下文是否够用）。
export function estimateTokens(text){
  if (!text) return 0;
  const s = String(text);
  let cjk = 0, other = 0;
  for (let i = 0; i < s.length; i++){
    const c = s.charCodeAt(i);
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)){
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.65 + other / 3.6);
}

/**
 * 剥掉模型输出里的思考标签。
 * 有的服务端不把思考拆到 reasoning_content，而是原样留在 content 里
 * （llama.cpp 设 reasoning_format=none 时就是这样），不剥就会渲染进气泡。
 * 放在 utils 里是因为 api.js（接收）和 markdown.js（历史渲染）都要用。
 */
export function stripThinkTags(text){
  return String(text || "")
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/<\/?think(?:ing)?>/gi, "")
    .trim();
}

export function genId(prefix){
  return (prefix || "id") + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
}

// 占位符替换
/**
 * 占位符替换。
 *
 * 必须**多轮**替换：卡片字段本身常常再写 {{user}} / {{char}}。
 * 例如 description 里写「[设定: {{user}}（26岁）车祸住院]」——
 * 单趟替换时，外层模板里还只有 {{char_description}} 这个记号，
 * 等它被替换进去时，遍历已经走过 user/char 了，于是卡片里的
 * {{user}} 原样留给模型，模型只能猜「谁是谁」，角色关系就反了。
 *
 * 轮数上限 4：防止某个值里恰好包含自己的记号（如角色名写成 "{{char}}"）导致死循环。
 */
export function replacePlaceholders(text, map){
  if (!text) return "";
  let out = String(text);
  // 宽容匹配：{{user}} / {{ user }} / {{User}} / {{ CHAR }} 都算数。
  // 以前只认精确的 "{{user}}"（无空格、小写），而卡片作者手写时这三种写法
  // 都很常见 —— 漏一个，占位符就原样吐给用户和模型看。
  const PH_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
  for (let pass = 0; pass < 4; pass++){
    let hit = false;
    out = out.replace(PH_RE, (whole, rawKey) => {
      const k = String(rawKey).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(map, k)) return whole;
      hit = true;
      return map[k] == null ? "" : String(map[k]);
    });
    if (!hit) break;
  }
  return out;
}

// 简易 JSON 提取（容错 LLM 输出）
export function extractJson(text){
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const i = s.indexOf("{"), j = s.lastIndexOf("}");
  if (i >= 0 && j > i) s = s.slice(i, j + 1);
  try { return JSON.parse(s); } catch { return null; }
}

export function downloadJson(obj, filename){
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 角色名首字头像色板（稳定 hash）
const AVATAR_COLORS = ["#7d4a8c","#8c4a2f","#33608a","#8a6d1d","#a82333","#2a9d8f","#9d4edd","#4a90e2"];
export function avatarColor(name){
  const s = String(name || "?");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

/* ============== 防误触点击 ==============
 * 场景：用户想复制 AI 回复里的某段文字，鼠标从正文按下、拖到下方的「选项按钮」上松开，
 *       浏览器会把这个动作识别成对按钮的 click → 直接把选项发出去，选项面板瞬间消失。
 *       同样，按钮上双击选词、按住拖动也会误触。
 *
 * 做法：不用 click，改用 pointerdown/pointerup 组合判定：
 *   1. 位移超过 MOVE_TOL 像素 → 视为拖动，不触发
 *   2. 松手时存在非空选区 → 视为复制操作，不触发
 *   3. 220ms 内出现第二次 pointerdown → 视为双击选词，取消触发
 *   4. 只认「按下和松开都发生在同一个元素内」的手势（click 依赖，天然满足）
 *
 * @param {HTMLElement} el
 * @param {(ev:PointerEvent)=>void} handler
 */
export function onSafeClick(el, handler){
  const MOVE_TOL = 6;
  let down = null;
  let pendingTimer = null;

  el.addEventListener("pointerdown", e => {
    // 双击的第二下：取消上一次待触发的 handler
    if (pendingTimer){
      clearTimeout(pendingTimer);
      pendingTimer = null;
      down = { x: e.clientX, y: e.clientY, t: Date.now(), cancelled: true };
      return;
    }
    down = { x: e.clientX, y: e.clientY, t: Date.now(), cancelled: false };
  });

  el.addEventListener("pointerup", e => {
    if (!down) return;
    const d = down;
    down = null;
    if (d.cancelled) return;

    const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y) > MOVE_TOL;
    if (moved) return; // 拖动 → 不触发

    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && String(sel).trim().length > 0) return; // 有选区 → 不触发

    // 延迟一拍确认不是双击的第一下
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      handler(e);
    }, 220);
  });

  // 拖出元素外松开 / 系统取消
  el.addEventListener("pointercancel", () => { down = null; });
  el.addEventListener("pointerleave", e => {
    // pointerleave 时若左键已按下且位移明显，视为拖走
    if (down && e.buttons === 1) down.cancelled = true;
  });
}

/** 当前是否有选中的文字（用于判断用户在做复制而非点击） */
export function hasTextSelection(){
  const sel = window.getSelection();
  return !!(sel && !sel.isCollapsed && String(sel).trim().length > 0);
}
