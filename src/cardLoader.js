// cardLoader.js - CCv3 角色卡加载器（支持 .json 和 SillyTavern PNG 卡）
import { genId, toast } from "./utils.js";
import { state, saveCard, deleteCard, loadCard } from "./store.js";
import { uploadAvatar } from "./avatarManager.js";

/**
 * 归一化一张 CCv3 卡片
 * 输入：原始 CCv3 JSON（顶层含 spec/data）
 * 输出：内部卡片对象 { id, name, nickname, data, lorebook, avatarId, source, createdAt, updatedAt }
 */
export function normalizeCard(raw, opts = {}){
  if (!raw) throw new Error("卡片数据为空");
  // 三种合法结构：
  //   A. CCv3：spec === "chara_card_v3" + raw.data
  //   B. CCv2 with data 包装：spec === "chara_card_v2" + raw.data（SillyTavern 导出）
  //   C. CCv2 平铺：顶层直接是 name/description（手写或老版本）
  const isV3 = raw.spec === "chara_card_v3" && raw.data;
  const isV2Wrapped = raw.spec === "chara_card_v2" && raw.data;
  const isV2Flat = !isV3 && !isV2Wrapped && (raw.name || raw.description);
  if (!isV3 && !isV2Wrapped && !isV2Flat){
    throw new Error("不是有效的 CCv2/CCv3 角色卡（缺 spec 或 name/description）");
  }
  const data = (isV3 || isV2Wrapped) ? Object.assign({}, raw.data) : Object.assign({}, raw);

  // 字段默认值
  const normalized = {
    name:         String(data.name || "未命名"),
    nickname:     String(data.nickname || ""),
    description:  String(data.description || ""),
    personality:  String(data.personality || ""),
    scenario:     String(data.scenario || ""),
    first_mes:    String(data.first_mes || ""),
    mes_example:  String(data.mes_example || ""),
    creator_notes:String(data.creator_notes || ""),
    system_prompt:String(data.system_prompt || ""),
    post_history_instructions: String(data.post_history_instructions || ""),
    alternate_greetings: Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [],
    group_only_greetings: Array.isArray(data.group_only_greetings) ? data.group_only_greetings : [],
    tags:         Array.isArray(data.tags) ? data.tags : [],
    creator:      String(data.creator || ""),
    character_version: String(data.character_version || "1.0"),
    extensions:   data.extensions && typeof data.extensions === "object" ? data.extensions : {},
  };

  // 提取 character_book → 内部 lorebook
  const lorebook = normalizeLorebook(data.character_book);
  normalized.character_book = undefined; // 内部不再保留，统一走 lorebook

  const card = {
    id: opts.id || genId("char"),
    name: normalized.name,
    nickname: normalized.nickname,
    data: normalized,
    lorebook,
    avatarId: opts.avatarId || null,
    folder: raw.folder || opts.folder || "",
    source: opts.source || "import",
    createdAt: opts.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  return card;
}

/** 手动创建一张空白卡（新建卡片编辑器用） */
export function createBlankCard(name){
  const now = Date.now();
  return {
    id: genId("char"),
    name: name || "未命名",
    nickname: "",
    data: {
      name: name || "未命名",
      nickname: "",
      description: "",
      personality: "",
      scenario: "",
      first_mes: "",
      mes_example: "",
      creator_notes: "",
      system_prompt: "",
      post_history_instructions: "",
      alternate_greetings: [],
      group_only_greetings: [],
      tags: [],
      creator: "",
      character_version: "1.0",
      extensions: {},
    },
    lorebook: {
      name: "", description: "",
      scanDepth: 16, tokenBudget: 2000,
      recursiveScanning: false, entries: [],
    },
    avatarId: null,
    source: "manual",
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 归一化 lorebook
 * 输入：CCv3 data.character_book
 * 输出：{ name, description, scanDepth, tokenBudget, recursiveScanning, entries[] }
 */
export function normalizeLorebook(cb){
  if (!cb || typeof cb !== "object"){
    return {
      name: "", description: "", scanDepth: 16, tokenBudget: 2000,
      recursiveScanning: false, entries: [],
    };
  }
  const entries = Array.isArray(cb.entries) ? cb.entries : [];
  return {
    name:        String(cb.name || ""),
    description: String(cb.description || ""),
    scanDepth:   Number(cb.scan_depth) > 0 ? Number(cb.scan_depth) : 16,
    tokenBudget: Number(cb.token_budget) > 0 ? Number(cb.token_budget) : 2000,
    recursiveScanning: !!cb.recursive_scanning,
    entries: entries.map((e, i) => ({
      id:   e.id || genId("e"),
      name: String(e.name || "条目 " + (i + 1)),
      keys: Array.isArray(e.keys) ? e.keys.map(String) : [],
      content: String(e.content || ""),
      enabled: e.enabled !== false,
      constant: !!e.constant,
      useRegex: !!e.use_regex,
      insertionOrder: Number(e.insertion_order) || i,
      extensions: e.extensions && typeof e.extensions === "object" ? e.extensions : {},
    })),
  };
}

/** 从 JSON 文本导入卡片 */
export function importFromJsonText(text, opts = {}){
  let raw;
  try { raw = JSON.parse(text); }
  catch (e) { throw new Error("JSON 解析失败：" + e.message); }
  const card = normalizeCard(raw, opts);
  if (!saveCard(card)) throw new Error("保存失败（可能存储已满）");
  return card;
}

/** 从 File 对象导入（自动识别 JSON / PNG） */
export async function importFromFile(file){
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".png") || file.type === "image/png"){
    return importFromPng(file);
  }
  const text = await file.text();
  return importFromJsonText(text, { source: "import" });
}

/**
 * 从 SillyTavern PNG 卡导入
 * PNG 卡规范：把 base64(JSON) 嵌在 tEXt chunk，keyword 为 "chara"（v2）或 "ccv3"（v3）
 * 同时把 PNG 作为立绘自动上传到 IndexedDB，关联到卡片
 */
export async function importFromPng(file){
  // 1. 解析 PNG chunk
  const buf = await file.arrayBuffer();
  const jsonText = extractPngCardJson(buf);
  if (!jsonText){
    throw new Error("PNG 中没找到角色卡数据（缺少 chara/ccv3 chunk）");
  }
  // 2. 先上传立绘（拿到 avatarId 再塞进卡）
  let avatarId = null;
  try {
    const uploaded = await uploadAvatar(file);
    avatarId = uploaded.avatarId;
  } catch (e) {
    console.warn("[cardLoader] PNG 立绘上传失败", e);
  }
  // 3. 解析 JSON 并归一化
  return importFromJsonText(jsonText, { source: "png", avatarId });
}

/**
 * 解析 PNG 二进制，提取角色卡 JSON 文本
 * 返回 null 表示没找到
 */
function extractPngCardJson(arrayBuffer){
  const bytes = new Uint8Array(arrayBuffer);
  // PNG 签名 8 字节：89 50 4E 47 0D 0A 1A 0A
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  let pos = 8;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  while (pos + 8 <= bytes.length){
    // chunk: [4字节长度][4字节类型][数据][4字节CRC]
    const len = (bytes[pos] << 24) | (bytes[pos+1] << 16) | (bytes[pos+2] << 8) | bytes[pos+3];
    const typeBytes = bytes.slice(pos+4, pos+8);
    const type = String.fromCharCode(...typeBytes);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > bytes.length) break;

    if (type === "tEXt"){
      // tEXt: keyword\0text
      const data = bytes.slice(dataStart, dataEnd);
      const nullIdx = data.indexOf(0);
      if (nullIdx > 0){
        const keyword = decoder.decode(data.slice(0, nullIdx)).toLowerCase();
        const text = decoder.decode(data.slice(nullIdx + 1));
        if (keyword === "chara" || keyword === "ccv3"){
          // 内容是 base64(JSON)
          try {
            const json = atobUtf8(text);
            return json;
          } catch (e) {
            console.warn("[cardLoader] tEXt base64 解码失败", e);
          }
        }
      }
    }
    // 跳到下一个 chunk（数据 + 4字节 CRC）
    pos = dataEnd + 4;
    if (type === "IEND") break;
  }
  return null;
}

/** atob 处理 UTF-8（避免中文乱码） */
function atobUtf8(b64){
  const bin = atob(b64.trim());
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

/** 导出为 CCv3 JSON（可下载） */
export function exportToJson(cardId){
  const card = loadCard(cardId);
  if (!card) return null;
  // 把内部 lorebook 还原为 character_book
  const cb = {
    name: card.lorebook.name,
    description: card.lorebook.description,
    scan_depth: card.lorebook.scanDepth,
    token_budget: card.lorebook.tokenBudget,
    recursive_scanning: card.lorebook.recursiveScanning,
    extensions: {},
    entries: card.lorebook.entries.map(e => ({
      name: e.name,
      keys: e.keys,
      content: e.content,
      enabled: e.enabled,
      constant: e.constant,
      use_regex: e.useRegex,
      insertion_order: e.insertionOrder,
      extensions: e.extensions || {},
    })),
  };
  const out = {
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: Object.assign({}, card.data, { character_book: cb }),
  };
  return out;
}

/** 删除卡片（含确认） */
export function removeCard(cardId){
  const card = loadCard(cardId);
  if (!card) return false;
  if (!confirm(`确定删除卡片「${card.data.name}」？该卡的对话历史也会一并删除。`)) return false;
  deleteCard(cardId);
  toast("已删除「" + card.data.name + "」", "ok");
  return true;
}

/** 列出所有卡片元信息 */
export function listCards(){
  return state.cardsIndex.slice().sort((a, b) => b.updatedAt - a.updatedAt);
}
