// chatArchive.js - 聊天记录自动归档 + 另存为
//
// 归档策略：
//   - 用 File System Access API（Chrome/Edge 86+ 支持）拿到目录句柄
//   - 句柄存 IndexedDB（File System API 对象可序列化到 IndexedDB，不能存 localStorage）
//   - 每次 saveChatHistory 时，把整段对话以 JSONL 形式覆盖写入
//     <选定目录>/airp_archive/<卡名>_<卡ID后6位>.jsonl
//   - 这样跨会话也有最新备份，且不占浏览器配额
//
// 另存为：
//   - 立即触发浏览器下载，两种格式：
//     .txt  可读对话脚本
//     .json 含卡片元信息 + 完整消息列表
//
// 浏览器兼容：
//   - 不支持 File System Access API（Firefox/Safari）时，归档功能优雅降级：
//     归档开关不可点，提示用"另存为"

import { state, loadCard } from "./store.js";
import { toast, downloadJson } from "./utils.js";

const ARCHIVE_IDB = "airp_archive_db";
const ARCHIVE_STORE = "handles";
const HANDLE_KEY = "archive_dir";

/* ============== IndexedDB 存目录句柄 ============== */
function openArchiveDb(){
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ARCHIVE_IDB, 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(ARCHIVE_STORE)){
        db.createObjectStore(ARCHIVE_STORE);
      }
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error);
  });
}

async function saveDirHandle(handle){
  const db = await openArchiveDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ARCHIVE_STORE, "readwrite");
    tx.objectStore(ARCHIVE_STORE).put(handle, HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

async function loadDirHandle(){
  try {
    const db = await openArchiveDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(ARCHIVE_STORE, "readonly");
      const req = tx.objectStore(ARCHIVE_STORE).get(HANDLE_KEY);
      req.onsuccess = e => resolve(e.target.result || null);
      req.onerror = e => reject(e.target.error);
    });
  } catch { return null; }
}

/* ============== 公共 API ============== */

/** 当前浏览器是否支持归档 */
export function isArchiveSupported(){
  return typeof window.showDirectoryPicker === "function";
}

/** 是否已开启归档（有有效句柄） */
export async function isArchiveEnabled(){
  const handle = await loadDirHandle();
  if (!handle) return false;
  // 校验权限还在
  const perm = await handle.queryPermission({ mode: "readwrite" });
  return perm === "granted";
}

/** 请求用户选择归档目录（用户首次开启） */
export async function enableArchive(){
  if (!isArchiveSupported()){
    toast("当前浏览器不支持自动归档（需 Chrome/Edge），请用「另存为」", "err");
    return false;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    // 请求权限
    const perm = await handle.requestPermission({ mode: "readwrite" });
    if (perm !== "granted"){
      toast("未授权目录访问", "err");
      return false;
    }
    await saveDirHandle(handle);
    toast(`归档目录已开启：${handle.name}/airp_archive/`, "ok");
    return true;
  } catch (e) {
    if (e.name !== "AbortError") toast("开启失败：" + e.message, "err");
    return false;
  }
}

/** 关闭归档（清掉句柄） */
export async function disableArchive(){
  try {
    const db = await openArchiveDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(ARCHIVE_STORE, "readwrite");
      tx.objectStore(ARCHIVE_STORE).delete(HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
    toast("已关闭自动归档", "ok");
    return true;
  } catch (e) {
    toast("关闭失败：" + e.message, "err");
    return false;
  }
}

/** 把指定卡的对话归档到磁盘（每次 saveChatHistory 后调用） */
export async function archiveChatHistory(cardId, history){
  if (!cardId || !Array.isArray(history)) return;
  const handle = await loadDirHandle();
  if (!handle) return;
  // 校验权限
  let perm = await handle.queryPermission({ mode: "readwrite" });
  if (perm !== "granted"){
    perm = await handle.requestPermission({ mode: "readwrite" });
    if (perm !== "granted") return; // 静默失败，不打扰对话
  }
  const card = loadCard(cardId);
  if (!card) return;
  try {
    const archiveDir = await handle.getDirectoryHandle("airp_archive", { create: true });
    const safeName = sanitizeFilename(card.data.name || cardId).slice(0, 40);
    const fileName = `${safeName}_${cardId.slice(-6)}.jsonl`;
    const fileHandle = await archiveDir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    // 元信息行 + 每条消息一行
    const lines = [];
    lines.push(JSON.stringify({
      _meta: {
        cardId, cardName: card.data.name,
        exportedAt: new Date().toISOString(),
        messageCount: history.length,
      },
    }));
    for (const m of history){
      lines.push(JSON.stringify({
        role: m.role,
        content: exportContent(m),
        ts: m.ts,
        time: m.ts ? new Date(m.ts).toISOString() : null,
      }));
    }
    await writable.write(lines.join("\n") + "\n");
    await writable.close();
  } catch (e) {
    console.warn("[archive] 写入失败", e);
  }
}

/** 另存为：立即下载当前卡的对话（.txt 或 .json） */
export function saveAsTranscript(cardId, format = "txt"){
  const card = loadCard(cardId);
  if (!card){ toast("卡片不存在", "err"); return; }
  const history = state.session.history || [];
  if (history.length === 0){ toast("当前没有对话", "err"); return; }

  const safeName = sanitizeFilename(card.data.name || "chat");
  const dateStr = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const baseName = `${safeName}_${dateStr}`;

  if (format === "json"){
    downloadJson({
      card: {
        id: card.id,
        name: card.data.name,
        nickname: card.data.nickname,
        exportedAt: new Date().toISOString(),
      },
      history: history.map(m => ({
        role: m.role,
        content: exportContent(m),
        ts: m.ts,
        time: m.ts ? new Date(m.ts).toISOString() : null,
      })),
    }, baseName + ".json");
  } else {
    // .txt：可读对话脚本
    const userName = "你";
    const charName = card.data.name || "角色";
    const lines = [];
    lines.push(`===========================================`);
    lines.push(`  ${charName} · 对话记录`);
    lines.push(`  导出时间：${new Date().toLocaleString("zh-CN")}`);
    lines.push(`  消息数：${history.length}`);
    lines.push(`===========================================\n`);
    for (const m of history){
      const speaker = m.role === "user" ? userName : (m.role === "assistant" ? charName : "【系统】");
      const time = m.ts ? new Date(m.ts).toLocaleString("zh-CN") : "";
      lines.push(`\n—— ${speaker}${time ? " · " + time : ""} ——\n`);
      lines.push(m.content || "");
    }
    const text = lines.join("\n");
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = baseName + ".txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  toast("已导出对话", "ok");
}

function sanitizeFilename(name){
  return String(name || "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
}

/**
 * 图片消息没有正文，导出时给一句可读占位。
 * 直接写 m.content 会在 .jsonl / .txt 里留一行空内容，导入回来时还对不上。
 */
function exportContent(m){
  if (m && m._image){
    const p = String(m._image.spec?.positive || "").slice(0, 120);
    return p ? `〔AI 插图〕${p}` : "〔AI 插图〕";
  }
  return m.content;
}
