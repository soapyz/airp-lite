// avatarManager.js - 立绘管理（IndexedDB 存储 + Canvas 压缩 + ObjectURL）
//
// 为什么用 IndexedDB 而不是 localStorage：
//   - localStorage 上限约 5MB，一张立绘 base64 就能撑爆
//   - IndexedDB 可存数百 MB 二进制 Blob
//   - 读取后通过 URL.createObjectURL 生成临时 URL 给 <img> 用
//
// 数据流：
//   上传:  File → Image → Canvas 压缩(长边≤800px, JPEG 0.85) → Blob → IndexedDB
//   读取:  avatarId → IndexedDB 取 Blob → URL.createObjectURL → <img src>

const DB_NAME = "airp_avatars";
const DB_VERSION = 1;
const STORE_NAME = "avatars";
// 长边上限：以前是 800，竖长图（1:3 全身像）会被压到宽度仅 260px 左右，
// 在 300px 宽的右栏里明显发虚。提到 1200，单张 JPEG 通常 80–250KB，IndexedDB 完全吃得下。
const MAX_EDGE = 1200;
const JPEG_QUALITY = 0.88;

let _dbPromise = null;

/** 打开/复用 IndexedDB */
function openDb(){
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)){
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error || new Error("IndexedDB 打开失败"));
  });
  return _dbPromise;
}

/** 写入一条记录 */
async function idbPut(record){
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

/** 读取一条记录 */
async function idbGet(id){
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = e => resolve(e.target.result || null);
    req.onerror = e => reject(e.target.error);
  });
}

/** 删除一条记录 */
async function idbDel(id){
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

/** 列出所有 id */
async function idbAllKeys(){
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAllKeys();
    req.onsuccess = e => resolve(e.target.result || []);
    req.onerror = e => reject(e.target.error);
  });
}

/* ============== ObjectURL 缓存（避免重复 createObjectURL） ============== */
const _urlCache = new Map(); // avatarId -> objectURL

/* ============== 压缩 ============== */
/**
 * 把 File 压缩成 JPEG Blob
 * - 长边超过 MAX_EDGE 时等比缩到 MAX_EDGE
 * - 统一输出 JPEG（PNG 透明会丢失，但体积小 5-10 倍，立绘场景值得）
 */
export function compressImage(file){
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.onload = e => {
      const img = new Image();
      img.onerror = () => reject(new Error("不是有效的图片文件"));
      img.onload = () => {
        let w = img.width, h = img.height;
        const maxEdge = Math.max(w, h);
        if (maxEdge > MAX_EDGE){
          const scale = MAX_EDGE / maxEdge;
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          blob => {
            if (!blob) return reject(new Error("Canvas 导出失败"));
            resolve({ blob, width: w, height: h, originalSize: file.size, compressedSize: blob.size });
          },
          "image/jpeg",
          JPEG_QUALITY
        );
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ============== 对外 API ============== */

/**
 * 上传一张立绘
 * @param {File} file
 * @returns {Promise<{avatarId, width, height, compressedSize}>}
 */
export async function uploadAvatar(file){
  if (!file || !file.type.startsWith("image/")){
    throw new Error("请选择图片文件");
  }
  const { blob, width, height, compressedSize } = await compressImage(file);
  const avatarId = "av_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  await idbPut({
    id: avatarId,
    blob,
    width,
    height,
    size: compressedSize,
    mime: "image/jpeg",
    createdAt: Date.now(),
  });
  return { avatarId, width, height, compressedSize };
}

/**
 * 获取立绘的 ObjectURL（可直接给 <img src>）
 * @param {string} avatarId
 * @returns {Promise<string|null>} 找不到返回 null
 */
export async function getAvatarUrl(avatarId){
  if (!avatarId) return null;
  if (_urlCache.has(avatarId)) return _urlCache.get(avatarId);
  try {
    const rec = await idbGet(avatarId);
    if (!rec || !rec.blob) return null;
    const url = URL.createObjectURL(rec.blob);
    _urlCache.set(avatarId, url);
    return url;
  } catch (e) {
    console.warn("[avatar] 读取失败", avatarId, e);
    return null;
  }
}

/**
 * 获取立绘元信息（不生成 ObjectURL）
 */
export async function getAvatarMeta(avatarId){
  if (!avatarId) return null;
  try {
    const rec = await idbGet(avatarId);
    if (!rec) return null;
    return { width: rec.width, height: rec.height, size: rec.size, createdAt: rec.createdAt };
  } catch { return null; }
}

/**
 * 删除立绘
 */
export async function deleteAvatar(avatarId){
  if (!avatarId) return;
  if (_urlCache.has(avatarId)){
    URL.revokeObjectURL(_urlCache.get(avatarId));
    _urlCache.delete(avatarId);
  }
  await idbDel(avatarId);
}

/**
 * 列出所有立绘 id（数据清理用）
 */
export async function listAllAvatarIds(){
  return idbAllKeys();
}

/**
 * 清空所有立绘（数据重置用）
 */
export async function clearAllAvatars(){
  const ids = await idbAllKeys();
  for (const id of ids){
    if (_urlCache.has(id)){
      URL.revokeObjectURL(_urlCache.get(id));
      _urlCache.delete(id);
    }
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

/* ============== 导出 / 导入（跨电脑迁移用） ============== */

function blobToDataUrl(blob){
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取 Blob 失败"));
    reader.onload = e => resolve(e.target.result);
    reader.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl){
  const [head, b64] = String(dataUrl).split(",");
  const mime = (head.match(/data:([^;]+)/) || [])[1] || "image/jpeg";
  const bin = atob(b64 || "");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/**
 * 导出全部立绘为 { id: {dataUrl, width, height, size, mime, createdAt} }
 */
export async function exportAllAvatars(){
  const ids = await idbAllKeys();
  const out = {};
  for (const id of ids){
    try {
      const rec = await idbGet(id);
      if (!rec?.blob) continue;
      out[id] = {
        dataUrl: await blobToDataUrl(rec.blob),
        width: rec.width || 0,
        height: rec.height || 0,
        size: rec.size || rec.blob.size || 0,
        mime: rec.mime || "image/jpeg",
        createdAt: rec.createdAt || Date.now(),
      };
    } catch (e) {
      console.warn("[avatar] 导出单条失败", id, e);
    }
  }
  return out;
}

/**
 * 导入立绘（merge：已存在同 id 则覆盖）
 * @returns {Promise<number>} 成功导入条数
 */
export async function importAvatars(map){
  if (!map || typeof map !== "object") return 0;
  let n = 0;
  for (const [id, rec] of Object.entries(map)){
    if (!rec?.dataUrl) continue;
    try {
      const blob = dataUrlToBlob(rec.dataUrl);
      await idbPut({
        id,
        blob,
        width: rec.width || 0,
        height: rec.height || 0,
        size: blob.size,
        mime: rec.mime || "image/jpeg",
        createdAt: rec.createdAt || Date.now(),
      });
      // 覆盖后作废旧 URL 缓存
      if (_urlCache.has(id)){
        URL.revokeObjectURL(_urlCache.get(id));
        _urlCache.delete(id);
      }
      n++;
    } catch (e) {
      console.warn("[avatar] 导入单条失败", id, e);
    }
  }
  return n;
}

/* ============== 引用统计与垃圾回收 ==============
 * 插图现在会进聊天历史，同时 IndexedDB 里的 Blob 从"生成即孤儿"变成"有人引用"。
 * 但删除消息、200 条上限截断、换浏览器都会留下没人引用的图，需要一个回收口。
 *
 * 漏掉任何一个引用源都会误删用户的东西，所以宁可多扫：
 *   卡片索引头像 / 每张卡的立绘 / 聊天背景 / 用户人设头像 / 历史里的插图(_image)
 */
export async function collectReferencedAvatarIds(){
  const used = new Set();
  const add = id => { if (id) used.add(String(id)); };

  // 直接扫 localStorage，不依赖 state.cardsIndex 是否已加载（后者可能为空）
  const cardIds = [];
  try {
    for (let i = 0; i < localStorage.length; i++){
      const k = localStorage.key(i) || "";
      if (k.startsWith("airp_card_")) cardIds.push(k.slice("airp_card_".length));
    }
  } catch (e){ console.warn("[avatar] 枚举卡片失败", e); }

  try {
    const ui = JSON.parse(localStorage.getItem("airp_ui_state") || "{}");
    add(ui?.userPersona?.avatarId);
  } catch {}

  for (const id of cardIds){
    let card = null;
    try { card = JSON.parse(localStorage.getItem("airp_card_" + id) || "null"); } catch {}
    if (card){
      add(card.avatarId);
      const ext = card.data?.extensions || {};
      add(ext.chatBg?.avatarId);
      add(ext.userPersona?.avatarId);
      // 情绪立绘：每张情绪图也是立绘 id，漏掉会被 GC 当成孤儿删掉
      for (const v of Object.values(ext.sprites?.emotions || {})) add(v);
    }
    try {
      const hist = JSON.parse(localStorage.getItem("airp_chat_" + id) || "[]");
      if (Array.isArray(hist)) for (const m of hist) add(m?._image?.avatarId);
    } catch {}
  }
  return used;
}

/** 单条即时回收：删掉一张插图后调用。仍被别处引用则不动 */
export async function releaseAvatarIfUnused(avatarId){
  if (!avatarId) return false;
  const used = await collectReferencedAvatarIds();
  if (used.has(String(avatarId))) return false;
  await deleteAvatar(avatarId);
  return true;
}

/**
 * 批量回收未被引用的图。
 * 默认 dryRun（只统计不删），并且设 7 天宽限期 —— 刚生成还没写进历史的图
 * 长得和孤儿一模一样，不能一刀切。
 */
export async function gcAvatars({ dryRun = true, minAgeMs = 7 * 24 * 3600 * 1000 } = {}){
  const used = await collectReferencedAvatarIds();
  const ids = await idbAllKeys();
  const now = Date.now();
  const targets = [];
  let freedBytes = 0;

  for (const id of ids){
    if (used.has(String(id))) continue;
    const rec = await idbGet(id);
    if (!rec) continue;
    if (minAgeMs > 0 && rec.createdAt && now - rec.createdAt < minAgeMs) continue;
    targets.push({ id, size: rec.size || 0, createdAt: rec.createdAt || 0 });
    freedBytes += rec.size || 0;
  }

  if (!dryRun) for (const t of targets) await deleteAvatar(t.id);
  return { total: ids.length, orphans: targets.length, freedBytes, keys: targets, dryRun };
}
