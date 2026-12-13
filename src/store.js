// store.js - 全局状态 + localStorage 持久化
// localStorage 分层：
//   airp_api_cfg         API 配置
//   airp_presets         全部预设
//   airp_cards_index     卡片元信息列表
//   airp_card_<id>       单卡完整数据
//   airp_chat_<cardId>   该卡对话历史
//   airp_ui_state        UI 状态

import { toast, genId } from "./utils.js";

const LS = {
  api:      "airp_api_cfg",
  presets:  "airp_presets",
  cardsIdx: "airp_cards_index",
  card:     id => "airp_card_" + id,
  chat:     id => "airp_chat_" + id,
  ui:       "airp_ui_state",
};

function safeGet(key, fallback){
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function safeSet(key, value){
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    if (e.name === "QuotaExceededError"){
      toast("localStorage 已满，请清理数据", "err");
    } else {
      toast("存储失败：" + e.message, "err");
    }
    return false;
  }
}
function safeDel(key){ try { localStorage.removeItem(key); } catch {} }

/* ============== 内存 state ============== */
export const state = {
  session: {
    cardId: null,
    history: [],            // [{role, content, ts, _lore: [entryId,...]}]
    loreActive: { entryIds: [], injectedText: "", tokens: 0 },
    streaming: false,
    error: null,
  },
  cardsIndex: [],           // [{id, name, nickname, avatarId, source, updatedAt, tags}]
  presets: {},              // {presetId: preset}
  apiCfg: {
    base: "https://api.deepseek.com/v1", key: "", model: "deepseek-chat",
    msgLayout: "auto",
    streamEnabled: true,   // 流式输出（关掉后一次性返回，慢但省事）
    thinking: "off",       // 思考模式：off / auto / on —— 角色扮演不需要长推理，默认关
    ctxSize: 0,            // 上下文窗口覆盖值，0 = 自动（本地探 /props，在线按模型名估）
    webSearch: "auto",     // 联网搜索：off / auto / on —— auto = 只在已知支持的服务商上开
  },
  ui: {
    activeCardId: null,
    activePresetId: "preset_default",
    rightTab: "lore",       // lore / preset / avatar / note / qr / bg / story / aide
    theme: "dark",          // dark(石墨黑) / dark-teal(墨青) / light(宣纸白) / light-grey(云白)
    avatarSize: "m",        // s / m / l / xl / xxl / custom —— 消息头像大小
    avatarPx: 90,           // custom 档用的像素值（24–160）
    avatarShape: "circle",  // circle 圆形 / rounded 圆角方 / square 方形
    avatarFocus: 12,        // 竖版立绘的裁切焦点（0=顶部，100=底部），默认偏上取脸
    immersive: false,       // 沉浸模式：隐藏左右栏
    userPersona: {          // 用户角色（user persona）— 全局默认，可被卡片级覆盖
      name: "",             // 用户名（默认空，prompt 用 "你"）
      description: "",      // 用户身份/外貌/性格描述
      avatarId: null,       // 我的头像（IndexedDB 里的资源 id）
    },
    enableOptions: true,    // 是否把 AI 回复结尾的编号列表识别为可点按钮
    optionAction: "fill",   // 点选项后：fill 填进输入框 / send 直接发送
    optionSendFormat: "asterisk", // 点选项后发送的包裹方式：plain | asterisk | quote | paren
  },
};

/* ============== API 配置 ============== */
export function loadApiCfg(){
  const defaults = {
    base: "https://api.deepseek.com/v1", key: "", model: "deepseek-chat",
    msgLayout: "auto",
    streamEnabled: true,
    thinking: "off",
    ctxSize: 0,
  };
  state.apiCfg = Object.assign(defaults, safeGet(LS.api, {}));
  // 老配置里没有这两个字段，Object.assign 会给到默认值；但若是脏值也顺手纠回来
  if (state.apiCfg.streamEnabled == null) state.apiCfg.streamEnabled = true;
  if (!["off", "auto", "on"].includes(state.apiCfg.thinking)) state.apiCfg.thinking = "off";
  // 上下文窗口覆盖值：非正数一律当「自动」
  {
    const c = Number(state.apiCfg.ctxSize);
    state.apiCfg.ctxSize = Number.isFinite(c) && c > 0 ? Math.round(c) : 0;
  }
  // 联网搜索：脏值兜回 auto（老配置没有这个键，走默认值 auto）
  if (!["off", "auto", "on"].includes(state.apiCfg.webSearch)) state.apiCfg.webSearch = "auto";
}
export function saveApiCfg(){ safeSet(LS.api, state.apiCfg); }

/* ============== API 可用性判定 ==============
 * 本地推理服务（llama.cpp / Ollama / LM Studio / KoboldCpp）默认不校验 key，
 * 所以「本地地址 + 空 key」也应当视为配置可用，否则用户每次都要随便敲几个字。
 */
const LOCAL_HOST_RE = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i;

/** 判断 Base URL 是否指向本机 / 局域网 */
export function isLocalEndpoint(base){
  if (!base) return false;
  try {
    const host = new URL(String(base).trim()).hostname;
    if (LOCAL_HOST_RE.test(host)) return true;
    if (/\.local$/i.test(host)) return true;            // mDNS
    if (/^10\./.test(host)) return true;                // 私有网段
    if (/^192\.168\./.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

/** 当前 API 是否可用（有 key，或指向本地端点） */
export function hasApi(cfg){
  const c = cfg || state.apiCfg;
  if (!c || !c.base) return false;
  if (c.key && String(c.key).trim()) return true;
  return isLocalEndpoint(c.base);
}

/* ============== 预设 ============== */
export function loadPresets(){
  state.presets = safeGet(LS.presets, {});
}
export function savePresets(){ safeSet(LS.presets, state.presets); }
export function getPreset(id){
  return state.presets[id] || null;
}
export function upsertPreset(p){
  if (!p.id) p.id = genId("preset");
  state.presets[p.id] = p;
  savePresets();
  return p.id;
}
/* 出厂预设删除记录（否则下次启动 ensureDefaultPreset 会把它加回来） */
const LS_DELETED_FACTORY = "airp_deleted_factory_presets";
export function getDeletedFactoryPresets(){
  return safeGet(LS_DELETED_FACTORY, []);
}
export function markFactoryPresetDeleted(id){
  const list = getDeletedFactoryPresets();
  if (!list.includes(id)){ list.push(id); safeSet(LS_DELETED_FACTORY, list); }
}
export function unmarkFactoryPresetDeleted(id){
  const list = getDeletedFactoryPresets().filter(x => x !== id);
  safeSet(LS_DELETED_FACTORY, list);
}

export function deletePreset(id){
  // 允许删除任何预设（含出厂），但必须至少留一个，否则发送时会算不出 prompt 层
  const ids = Object.keys(state.presets);
  if (ids.length <= 1 && ids.includes(id)){
    toast("至少要保留一个预设", "err");
    return false;
  }
  delete state.presets[id];
  savePresets();
  if (id === "preset_default" || id === "preset_novel") markFactoryPresetDeleted(id);
  if (state.ui.activePresetId === id){
    // 切到剩下的第一个（优先出厂，其次按名字）
    const rest = Object.keys(state.presets);
    state.ui.activePresetId = rest.includes("preset_default") ? "preset_default" : (rest[0] || "preset_default");
  }
  return true;
}

/* ============== 卡片索引 ============== */
export function loadCardsIndex(){
  state.cardsIndex = safeGet(LS.cardsIdx, []);
}
export function saveCardsIndex(){ safeSet(LS.cardsIdx, state.cardsIndex); }

/* ============== 单卡数据 ============== */
export function loadCard(id){
  return safeGet(LS.card(id), null);
}
export function saveCard(card){
  if (!card || !card.id) return false;
  card.updatedAt = Date.now();
  const ok = safeSet(LS.card(card.id), card);
  if (ok){
    const idx = state.cardsIndex.findIndex(c => c.id === card.id);
    const meta = {
      id: card.id,
      name: card.data?.name || card.name || "未命名",
      nickname: card.data?.nickname || "",
      avatarId: card.avatarId || null,
      source: card.source || "manual",
      tags: card.data?.tags || [],
      folder: card.folder || "",
      updatedAt: card.updatedAt,
    };
    if (idx >= 0) state.cardsIndex[idx] = meta;
    else state.cardsIndex.push(meta);
    saveCardsIndex();
  }
  return ok;
}
export function deleteCard(id){
  safeDel(LS.card(id));
  safeDel(LS.chat(id));
  state.cardsIndex = state.cardsIndex.filter(c => c.id !== id);
  saveCardsIndex();
  if (state.session.cardId === id){
    state.session.cardId = null;
    state.session.history = [];
  }
  if (state.ui.activeCardId === id) state.ui.activeCardId = null;
}

/* ============== 对话历史 ============== */
export function loadChatHistory(cardId){
  return safeGet(LS.chat(cardId), []);
}
export function saveChatHistory(cardId, history){
  // 限制最多 200 条
  if (history.length > 200) history = history.slice(history.length - 200);
  safeSet(LS.chat(cardId), history);
  // 异步触发归档（不阻塞主流程，失败静默）
  import("./chatArchive.js").then(m => {
    m.archiveChatHistory(cardId, history).catch(() => {});
  }).catch(() => {});
}
export function clearChatHistory(cardId){
  safeDel(LS.chat(cardId));
}

/* ============== UI 状态 ============== */
export function loadUiState(){
  state.ui = Object.assign(
    {
      activeCardId: null,
      activePresetId: "preset_default",
      rightTab: "lore",
      theme: "dark",
      avatarSize: "m",
      avatarPx: 90,
      avatarShape: "circle",
      avatarFocus: 12,
      immersive: false,
      userPersona: { name: "", description: "", avatarId: null },
      enableOptions: true,
      optionAction: "fill",
      optionSendFormat: "asterisk",
      cardFilter: { query: "", groupBy: "none", activeTag: "__all__", activeFolder: "__all__" },
    },
    safeGet(LS.ui, {})
  );
  // 兼容老数据：补齐 cardFilter
  if (!state.ui.cardFilter || typeof state.ui.cardFilter !== "object"){
    state.ui.cardFilter = { query: "", groupBy: "none", activeTag: "__all__", activeFolder: "__all__" };
  }
  // 兼容老数据：如果 userPersona 缺失字段，补齐
  if (!state.ui.userPersona) state.ui.userPersona = { name: "", description: "", avatarId: null };
  if (typeof state.ui.userPersona.name !== "string") state.ui.userPersona.name = "";
  if (typeof state.ui.userPersona.description !== "string") state.ui.userPersona.description = "";
  if (!("avatarId" in state.ui.userPersona)) state.ui.userPersona.avatarId = null;
  // 兼容老数据：选项开关 / 发送格式
  if (typeof state.ui.enableOptions !== "boolean") state.ui.enableOptions = true;
  if (!["fill", "send"].includes(state.ui.optionAction)) state.ui.optionAction = "fill";
  if (!["plain", "asterisk", "quote", "paren"].includes(state.ui.optionSendFormat)){
    state.ui.optionSendFormat = "asterisk";
  }
  // 白名单校验：脏值一律回落到默认，避免手改 localStorage 后整页配色崩掉
  if (!["dark", "dark-teal", "light", "light-grey"].includes(state.ui.theme)){
    state.ui.theme = "dark";
  }
  if (!["s", "m", "l", "xl", "xxl", "custom"].includes(state.ui.avatarSize)) state.ui.avatarSize = "m";
  // custom 档的像素值：夹到 24–160，NaN 回 90（防手改 localStorage 后头像消失）
  {
    const px = Number(state.ui.avatarPx);
    state.ui.avatarPx = Number.isFinite(px) ? Math.min(160, Math.max(24, Math.round(px))) : 90;
  }
  if (!["circle", "rounded", "square"].includes(state.ui.avatarShape)) state.ui.avatarShape = "circle";
  {
    const f = Number(state.ui.avatarFocus);
    state.ui.avatarFocus = Number.isFinite(f) ? Math.min(100, Math.max(0, Math.round(f))) : 12;
  }
  state.ui.immersive = !!state.ui.immersive;
}
export function saveUiState(){ safeSet(LS.ui, state.ui); }

/* ============== 用户角色（user persona） ============== */
/**
 * 取生效的 user persona：卡片级覆盖 > 全局
 * @returns {{name:string, description:string, avatarId:string|null, source:"card"|"global"|"default"}}
 */
export function getEffectiveUserPersona(cardId){
  // 卡片级覆盖
  if (cardId){
    const card = loadCard(cardId);
    const cardPersona = card?.data?.extensions?.userPersona;
    if (cardPersona && (cardPersona.name?.trim() || cardPersona.description?.trim() || cardPersona.avatarId)){
      return {
        name: cardPersona.name || "",
        description: cardPersona.description || "",
        avatarId: cardPersona.avatarId || null,
        source: "card",
      };
    }
  }
  // 全局
  const global = state.ui.userPersona || {};
  if (global.name?.trim() || global.description?.trim() || global.avatarId){
    return {
      name: global.name || "",
      description: global.description || "",
      avatarId: global.avatarId || null,
      source: "global",
    };
  }
  // 默认
  return { name: "", description: "", avatarId: null, source: "default" };
}

/* ============== 初始化 ============== */
export function initStore(){
  loadApiCfg();
  loadPresets();
  loadCardsIndex();
  loadUiState();
}

/* ============== 数据导出/清空 ============== */
export function exportAllData(){
  const dump = {
    api: state.apiCfg,
    presets: state.presets,
    cardsIndex: state.cardsIndex,
    cards: {},
    chats: {},
    ui: state.ui,
  };
  state.cardsIndex.forEach(meta => {
    dump.cards[meta.id] = loadCard(meta.id);
    dump.chats[meta.id] = loadChatHistory(meta.id);
  });
  return dump;
}

/**
 * 带立绘的完整导出（异步）。
 * 立绘存在 IndexedDB，需转成 base64 一并打包，才能真正"换电脑可玩"。
 * @param {(msg:string)=>void} [onProgress] 进度回调
 */
export async function exportAllDataAsync(onProgress){
  const dump = exportAllData();
  dump.format = "airp-backup-v2";
  try {
    onProgress?.("正在打包立绘…");
    const m = await import("./avatarManager.js");
    dump.avatars = await m.exportAllAvatars();
    dump.avatarCount = Object.keys(dump.avatars).length;
  } catch (e) {
    console.warn("[store] 立绘导出失败（不影响其余数据）", e);
    dump.avatars = {};
    dump.avatarCount = 0;
  }
  return dump;
}

/** 导入全量数据（exportAllData 的逆操作）。返回 {ok, imported:{...}, error?} */
export function importAllData(dump, opts = {}){
  if (!dump || typeof dump !== "object"){
    return { ok: false, error: "数据格式不对（不是有效 JSON 对象）" };
  }
  const merge = opts.merge !== false; // 默认合并；传 merge:false 则覆盖
  const stats = { presets: 0, cards: 0, chats: 0, api: false, ui: false };

  try {
    // 1. API 配置
    if (dump.api && typeof dump.api === "object"){
      state.apiCfg = Object.assign({}, dump.api);
      saveApiCfg();
      stats.api = true;
    }
    // 2. 预设
    if (dump.presets && typeof dump.presets === "object"){
      if (!merge) state.presets = {};
      Object.assign(state.presets, dump.presets);
      savePresets();
      stats.presets = Object.keys(dump.presets).length;
    }
    // 3. 卡片索引（需要重建）
    if (Array.isArray(dump.cardsIndex)){
      if (!merge) state.cardsIndex = [];
      // 合并：按 id 去重，dump 优先
      const map = new Map();
      state.cardsIndex.forEach(c => map.set(c.id, c));
      dump.cardsIndex.forEach(c => map.set(c.id, c));
      state.cardsIndex = Array.from(map.values());
      saveCardsIndex();
    }
    // 4. 单卡数据
    if (dump.cards && typeof dump.cards === "object"){
      for (const [id, card] of Object.entries(dump.cards)){
        if (!card || !card.id) continue;
        safeSet(LS.card(card.id), card);
        stats.cards++;
      }
    }
    // 5. 对话历史
    if (dump.chats && typeof dump.chats === "object"){
      for (const [id, history] of Object.entries(dump.chats)){
        if (!Array.isArray(history)) continue;
        safeSet(LS.chat(id), history);
        stats.chats++;
      }
    }
    // 6. UI 状态
    if (dump.ui && typeof dump.ui === "object"){
      state.ui = Object.assign({}, state.ui, dump.ui);
      saveUiState();
      stats.ui = true;
    }
    return { ok: true, imported: stats };
  } catch (e){
    return { ok: false, error: e.message, imported: stats };
  }
}

export function clearAllData(){
  if (!confirm("确定要清空所有数据吗？（卡片、对话、预设、API 配置全部删除，立绘也会一并清除）")) return;
  Object.keys(localStorage)
    .filter(k => k.startsWith("airp_"))
    .forEach(k => localStorage.removeItem(k));
  // clearAllData 也会清掉 airp_deleted_factory_presets，出厂预设下次启动自动恢复
  // 同时清 IndexedDB 立绘库
  try {
    indexedDB.deleteDatabase("airp_avatars");
  } catch (e) { console.warn("清 IndexedDB 失败", e); }
  location.reload();
}
