// tts.js - TTS 朗读（浏览器内置 + 自定义 API + 本机 Qwen3-TTS）
// 四层兜底：
//   1. browser  - 浏览器 speechSynthesis（免费零配置，效果一般）
//   2. openai   - OpenAI 兼容 /v1/audio/speech 端点（OpenAI / SiliconFlow / 其他）
//   3. local    - 本地 TTS 服务（GPT-SoVITS / edge-tts / 其他自定义 URL）
//   4. qwen     - 本机 Qwen3-TTS sidecar（airp-tts/server.py，同样走 OpenAI 兼容协议）
import { state } from "./store.js";
import { toast, delay } from "./utils.js";

const LS_TTS = "airp_tts_cfg";

/* ============== 配置存取 ============== */
export function loadTtsCfg(){
  try {
    const raw = localStorage.getItem(LS_TTS);
    return Object.assign(defaultTtsCfg(), raw ? JSON.parse(raw) : {});
  } catch { return defaultTtsCfg(); }
}
export function saveTtsCfg(cfg){
  try { localStorage.setItem(LS_TTS, JSON.stringify(cfg)); return true; }
  catch { return false; }
}
function defaultTtsCfg(){
  return {
    provider: "browser",     // browser / openai / local / qwen
    autoRead: false,          // 自动朗读新 assistant 消息
    // browser 内置
    browserVoice: "",         // speechSynthesis voice name（空=默认）
    browserRate: 1.0,         // 语速 0.5-2.0
    browserPitch: 1.0,        // 音调 0-2
    // openai 兼容
    openaiBase: "",           // https://api.openai.com/v1 或自建
    openaiKey: "",
    openaiModel: "tts-1",     // tts-1 / tts-1-hd / 其他
    openaiVoice: "alloy",     // alloy/echo/fable/onyx/nova/shimmer
    // local 自定义
    localUrl: "",             // http://127.0.0.1:9880 等
    localFormat: "openai",    // openai / raw（自定义协议）
    // qwen（本机 Qwen3-TTS sidecar，见 D:\AI\Audio\airp-tts\server.py）
    qwenUrl: "http://127.0.0.1:8000",
    qwenVoice: "default",     // voices/ 里的参考音频名；default = 模型自带音色
    qwenFormat: "wav",
    qwenSpeed: 1.0,           // 浏览器端变速（服务端不做变速，避免重采样损伤音质）
    // 缓存放哪：true = 存到 sidecar 的 cache/ 目录（普通 wav，能双击听、能用资源管理器删、换浏览器还在）
    //          false = 老做法，存浏览器 IndexedDB（最多 300MB，清 profile 就没了）
    qwenServerCache: true,
    // 朗读范围：all = 整段读；dialogue = 只读对白，旁白留停顿（人眼自己看）
    ttsMode: "all",
  };
}

/* ============== 音频缓存 ==============
 * 重播一次就重新合成一次是纯浪费：本机 Qwen 每段要 3~10 秒（要加载 1.45G 模型），
 * 云端则按字数计费。这里按「文本 + 音色 + 语速」缓存成 Blob，第二次点秒开。
 */
const TTS_DB = "airp_tts_cache";
const TTS_STORE = "clips";
const TTS_MAX_BYTES = 300 * 1024 * 1024;   // 上限 300MB，超了按最久未用淘汰
let _ttsDbPromise = null;
let _ttsPuts = 0;

function openTtsDb(){
  if (_ttsDbPromise) return _ttsDbPromise;
  _ttsDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(TTS_DB, 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(TTS_STORE)){
        db.createObjectStore(TTS_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error || new Error("缓存库打不开"));
  });
  return _ttsDbPromise;
}

/** 短字符串哈希（djb2），把长文本压成定长 key */
function hashStr(s){
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + "_" + s.length.toString(36);
}

async function ttsCacheGet(key){
  try {
    const db = await openTtsDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(TTS_STORE, "readonly");
      const req = tx.objectStore(TTS_STORE).get(key);
      req.onsuccess = () => resolve(req.result?.blob || null);
      req.onerror = () => resolve(null);
    });
  } catch { return null; }
}

async function ttsCachePut(key, blob){
  try {
    const db = await openTtsDb();
    await new Promise((resolve) => {
      const tx = db.transaction(TTS_STORE, "readwrite");
      tx.objectStore(TTS_STORE).put({ id: key, blob, size: blob.size, at: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    // 每 20 次顺手清一次，不做定时器
    if (++_ttsPuts % 20 === 0) ttsCachePrune().catch(() => {});
  } catch {}
}

/** 超配额时按最久未播放淘汰 */
async function ttsCachePrune(){
  try {
    const db = await openTtsDb();
    const all = await new Promise((resolve) => {
      const tx = db.transaction(TTS_STORE, "readonly");
      const req = tx.objectStore(TTS_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    let total = all.reduce((n, r) => n + (r.size || 0), 0);
    if (total <= TTS_MAX_BYTES) return 0;
    all.sort((a, b) => (a.at || 0) - (b.at || 0));
    let removed = 0;
    const tx = db.transaction(TTS_STORE, "readwrite");
    for (const r of all){
      if (total <= TTS_MAX_BYTES * 0.8) break;
      tx.objectStore(TTS_STORE).delete(r.id);
      total -= r.size || 0;
      removed++;
    }
    await new Promise(res => { tx.oncomplete = () => res(); tx.onerror = () => res(); });
    return removed;
  } catch { return 0; }
}

/** 存储面板用：缓存了多少、占多大 */
export async function ttsCacheStats(){
  try {
    const db = await openTtsDb();
    const all = await new Promise((resolve) => {
      const tx = db.transaction(TTS_STORE, "readonly");
      const req = tx.objectStore(TTS_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    return { count: all.length, bytes: all.reduce((n, r) => n + (r.size || 0), 0) };
  } catch { return { count: 0, bytes: 0 }; }
}

export async function clearTtsCache(){
  try {
    const db = await openTtsDb();
    await new Promise((resolve) => {
      const tx = db.transaction(TTS_STORE, "readwrite");
      tx.objectStore(TTS_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    return true;
  } catch { return false; }
}

/* ============== 统一音频播放 ==============
 * 以前每个 speak* 函数各自 new Audio()、各自 setTimeout(revoke)，
 * 结果 stop() 根本停不掉已经在播的网络音频，按钮图标还会瞬间弹回去。
 * 现在统一走这里：模块级只保留一个在播实例，随时可掐断。
 */
let _curAudio = null;
let _curUrl = null;
let _settleCurrent = null;   // 正在等待播放结束的那个 Promise 的收尾函数
let _speakAbort = null;      // 正在请求中的 AbortController
let _onFirstAudio = null;    // 第一声真正响起时回调（用于把 ⏳ 换成 ⏸）

/** 触发"第一声已响起"回调，只触发一次 */
function fireFirstAudio(){
  const f = _onFirstAudio;
  _onFirstAudio = null;
  if (f){ try { f(); } catch {} }
}

function releaseAudio(){
  const settle = _settleCurrent;
  _settleCurrent = null;

  const a = _curAudio;
  _curAudio = null;
  if (a){
    try { a.pause(); } catch {}
    try { a.removeAttribute("src"); a.load(); } catch {}
  }
  const u = _curUrl;
  _curUrl = null;
  if (u){ try { URL.revokeObjectURL(u); } catch {} }
  // 通知等待方"被中断了"，否则 await 会一直挂着，按钮永远停在 ⏸
  if (settle) settle(false);
}

/**
 * 播放一段音频，**等到真正播完才 resolve**。
 * 以前 `await audio.play()` 只等"开始播"，所以图标一闪就弹回去了。
 * @param {Blob} blob
 * @param {number} rate 播放速率（0.5~3，1=原速）
 * @returns {Promise<boolean>} true=正常播完，false=被 stop() 打断或出错
 */
function playBlob(blob, rate = 1){
  releaseAudio();
  const url = URL.createObjectURL(blob);
  _curUrl = url;
  const audio = new Audio(url);
  _curAudio = audio;
  if (rate && Math.abs(rate - 1) > 0.01){
    audio.playbackRate = rate;
    // Chrome/Edge 默认保持音高，变速不变调
    if ("preservesPitch" in audio) audio.preservesPitch = true;
  }

  return new Promise(resolve => {
    let settled = false;
    const finish = ok => { if (!settled){ settled = true; resolve(ok); } };
    _settleCurrent = () => finish(false);
    audio.onplaying = () => fireFirstAudio();   // 真正出声那一刻
    audio.onended = () => { finish(true); releaseAudio(); };
    audio.onerror = () => finish(false);
    audio.play().catch(() => finish(false));
  });
}

/* ============== 浏览器内置 TTS ============== */
let _browserVoicesCache = null;
function getBrowserVoices(){
  if (_browserVoicesCache) return _browserVoicesCache;
  if (!window.speechSynthesis) return [];
  _browserVoicesCache = window.speechSynthesis.getVoices();
  // Chrome 第一次调用返回空，需要异步
  if (_browserVoicesCache.length === 0){
    window.speechSynthesis.onvoiceschanged = () => {
      _browserVoicesCache = window.speechSynthesis.getVoices();
    };
  }
  return _browserVoicesCache;
}

export function listBrowserVoices(){
  return getBrowserVoices().map(v => ({
    name: v.name,
    lang: v.lang,
    localService: v.localService,
  }));
}

function speakBrowser(text, cfg){
  if (!window.speechSynthesis){
    toast("当前浏览器不支持 speechSynthesis", "err");
    return Promise.resolve(false);
  }
  window.speechSynthesis.cancel(); // 停掉之前
  const utt = new SpeechSynthesisUtterance(text);
  utt.rate = cfg.browserRate ?? 1.0;
  utt.pitch = cfg.browserPitch ?? 1.0;
  utt.lang = "zh-CN";
  if (cfg.browserVoice){
    const voices = getBrowserVoices();
    const v = voices.find(x => x.name === cfg.browserVoice);
    if (v) utt.voice = v;
  }

  // 以前这里同步 return true，于是 await 一结束按钮就复位成 🔊, 而语音还在念。
  // 浏览器合成没有 Blob 可等，只能挂 onend / onerror。
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => { if (!settled){ settled = true; _settleCurrent = null; resolve(ok); } };
    _settleCurrent = () => finish(false);   // stop() 走 releaseAudio 时会调到
    utt.onend = () => finish(true);
    utt.onerror = () => finish(false);
    window.speechSynthesis.speak(utt);
    fireFirstAudio();      // 浏览器合成没有加载延迟，直接算"已出声"
  });
}

/* ============== OpenAI 兼容 TTS ============== */
async function speakOpenAI(text, cfg){
  if (!cfg.openaiBase || !cfg.openaiKey){
    toast("请先配置 OpenAI 兼容 TTS 端点", "err");
    return false;
  }
  try {
    const url = cfg.openaiBase.replace(/\/+$/, "") + "/audio/speech";
    const input = text.slice(0, 4000);
    const key = hashStr(`openai|${url}|${cfg.openaiModel}|${cfg.openaiVoice}|${input}`);
    const hit = await ttsCacheGet(key);
    if (hit) return await playBlob(hit);      // 重播命中缓存，不再计费

    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.openaiKey,
      },
      body: JSON.stringify({
        model: cfg.openaiModel || "tts-1",
        input,
        voice: cfg.openaiVoice || "alloy",
      }),
    });
    if (!resp.ok){
      const errText = await resp.text().catch(() => "");
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }
    const blob = await resp.blob();
    ttsCachePut(key, blob).catch(() => {});
    return await playBlob(blob);
  } catch (e){
    toast("OpenAI TTS 失败：" + e.message.slice(0, 100), "err");
    return false;
  }
}

/* ============== 本地 TTS（自定义 URL） ============== */
async function speakLocal(text, cfg){
  if (!cfg.localUrl){
    toast("请先配置本地 TTS 服务地址", "err");
    return false;
  }
  try {
    // 默认假设 OpenAI 兼容协议（GPT-SoVITS / edge-tts-server 等都支持）
    const url = cfg.localUrl.replace(/\/+$/, "") + "/v1/audio/speech";
    const input = text.slice(0, 4000);
    const key = hashStr(`local|${url}|${cfg.openaiModel}|${cfg.openaiVoice}|${input}`);
    const hit = await ttsCacheGet(key);
    if (hit) return await playBlob(hit);

    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.openaiModel || "tts-1",
        input,
        voice: cfg.openaiVoice || "alloy",
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    ttsCachePut(key, blob).catch(() => {});
    return await playBlob(blob);
  } catch (e){
    toast("本地 TTS 失败：" + e.message.slice(0, 100), "err");
    return false;
  }
}

/* ============== 本机 Qwen3-TTS（airp-tts sidecar） ============== */

/* ---- 切段参数（实测得来，改小会断音） ----
 * 瓶颈不在合成速度（CPU 约 1.9x 实时），而在 llama-tts 每次都要重新加载
 * 1.45G 模型，固定开销约 3.4 秒（GPU 约 1.7 秒）。服务端串行，所以
 * "播第 i 段"的同时才在合成第 i+1 段，必须满足：
 *     本段播放时长  >  固定开销 + 下一段合成时长
 *     dur > 3.4 + dur/1.91   =>   dur > 7.2 秒   =>   约 33 字
 * 取 56 字（≈12 秒音频）留 2.5 秒余量。首段也必须是这个长度：
 * 首段短了会"先出声、然后干等下一段合成完"，比晚一点出声更难受。
 * 上限 130 字，再长单次合成会超时。
 */
const QWEN_MIN_CHARS = 56;
const QWEN_MID_CHARS = 34;    // 提前收段的最低字数（低于它不许切）
const QWEN_MAX_CHARS = 130;
const QWEN_PREFETCH = 2;      // 请求提前排队，避免边播边合成的 RTT 抖动

/**
 * 把文本切成适合本机 Qwen3-TTS 合成的段落。
 * 导出是为了方便在控制台里单独验证切分结果。
 */
export function chunkForQwen(text){
  const s = String(text || "").replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
  if (!s) return [];

  // 1) 先按句末标点切；超长句再按逗号切，还超长就硬切
  const sentences = [];
  for (const seg of s.split(/(?<=[。！？；…!?;\n])/)){
    const t = seg.trim();
    if (!t) continue;
    if (t.length <= QWEN_MAX_CHARS){ sentences.push(t); continue; }
    let buf = "";
    for (const piece of t.split(/(?<=[，、,])/)){
      if (piece.length > QWEN_MAX_CHARS){
        if (buf){ sentences.push(buf); buf = ""; }
        for (let i = 0; i < piece.length; i += QWEN_MAX_CHARS){
          sentences.push(piece.slice(i, i + QWEN_MAX_CHARS));
        }
        continue;
      }
      if ((buf + piece).length > QWEN_MAX_CHARS && buf){ sentences.push(buf); buf = ""; }
      buf += piece;
    }
    if (buf.trim()) sentences.push(buf.trim());
  }

  // 2) 攒够长度再发，避免为几个字白等一次 3.4 秒的模型加载
  const chunks = [];
  let buf = "";
  const flush = () => { if (buf.trim()){ chunks.push(buf.trim()); buf = ""; } };
  for (const sen of sentences){
    // 只在他处"装不下"时提前收段，且要求已攒够 MID 字；
    // 否则宁可让这段略微超过上限，也不要切出一个撑不住播放时长的小段
    if (buf.length >= QWEN_MID_CHARS && (buf + sen).length > QWEN_MAX_CHARS) flush();
    buf += sen;
    if (buf.length >= QWEN_MIN_CHARS) flush();
  }
  flush();
  return chunks;
}

/** 连不上时区分「服务没起」和「被跨域拦了」，跟 ComfyUI 那边一个套路 */
async function qwenHint(base, err){
  if (!/Failed to fetch|NetworkError|Load failed/i.test(err?.message || "")) return err.message;
  try {
    await fetch(base + "/health", { mode: "no-cors", cache: "no-store" });
    return "服务在运行，但没允许本页跨域访问（CORS）。请用 airp-tts 自带的启动脚本重开服务。";
  } catch {
    return "连不上 TTS 服务。先双击 D:\\AI\\Audio\\airp-tts\\启动-airp-TTS.bat，\n" +
           "等窗口出现「监听 http://127.0.0.1:8000」再试。";
  }
}

/** 拉音色列表（就是 voices 目录里的 wav 文件名），顺带返回服务端信息 */
export async function listQwenVoices(url){
  const base = (url || "http://127.0.0.1:8000").replace(/\/+$/, "");
  const resp = await fetch(base + "/v1/models");
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const j = await resp.json();
  return (j?.data || []).map(x => x.id || x.name).filter(Boolean);
}

/** 探测 sidecar 是否在线，返回 /health 的内容（测「测试连接」按钮用） */
export async function probeQwen(url){
  const base = (url || "http://127.0.0.1:8000").replace(/\/+$/, "");
  const resp = await fetch(base + "/health", { cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json();
}

function qwenFetchBlob(base, part, cfg, signal){
  return fetch(base + "/v1/audio/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },   // 本机服务，不带 Authorization
    body: JSON.stringify({
      model: "qwen3-tts",
      input: part,
      voice: cfg.qwenVoice || "default",
      response_format: "wav",
      cache: cfg.qwenServerCache !== false,             // 让服务端自己查磁盘缓存
    }),
    signal,
  }).then(async resp => {
    if (!resp.ok){
      const t = await resp.text().catch(() => "");
      throw new Error(`服务返回 HTTP ${resp.status}：${t.slice(0, 160)}`);
    }
    const blob = await resp.blob();
    if (!blob.size) throw new Error("服务返回了空音频（看 sidecar 控制台日志）");
    // 空串 = 旧版 sidecar，没有磁盘缓存；"hit"/"miss"/"off" = 新版
    const cacheState = resp.headers.get("X-Airp-Cache") || "";
    return { blob, cacheState };
  });
}

/* 探测服务端有没有磁盘缓存。第一次请求后就知道，之后不用再问。 */
let _qwenServerCache = null;   // null=未知 / true / false
export function qwenServerCacheKnown(){ return _qwenServerCache; }

/** 存储面板：读服务端缓存统计（旧版服务端会抛错，面板里当"不支持"处理） */
export async function qwenCacheStats(url){
  const base = (url || "http://127.0.0.1:8000").replace(/\/+$/, "");
  const resp = await fetch(base + "/v1/audio/cache", { cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json();
}

/** 清空服务端磁盘缓存 */
export async function clearQwenCache(url){
  const base = (url || "http://127.0.0.1:8000").replace(/\/+$/, "");
  const resp = await fetch(base + "/v1/audio/cache", { method: "DELETE" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json();
}

async function speakQwen(segs, cfg){
  const base = (cfg.qwenUrl || "http://127.0.0.1:8000").replace(/\/+$/, "");
  // 把「对白 / 停顿」展开成逐段任务：停顿占一个位置，但不去合成
  const items = [];
  for (const seg of segs){
    if (seg.pause){ items.push({ pause: seg.pause }); continue; }
    for (const t of chunkForQwen(seg.speak)) items.push({ text: t });
  }
  if (!items.some(it => it.text)) return false;

  const ctrl = new AbortController();
  _speakAbort = ctrl;
  const rate = Math.min(3, Math.max(0.5, Number(cfg.qwenSpeed) || 1));

  // 合成 + 缓存：同一段文字第二次读直接命中，不再等 3~10 秒。
  // 优先让 sidecar 存磁盘 —— 那边就是普通 wav 文件，能双击听、能用资源管理器清、
  // 换浏览器还在，也不占浏览器配额。只有确认服务端是旧版（没有 X-Airp-Cache 头），
  // 才退回浏览器 IndexedDB。
  const wantServerCache = cfg.qwenServerCache !== false;
  const synth = (text) => {
    const key = hashStr(`qwen|${base}|${cfg.qwenVoice || "default"}|${text}`);
    return (async () => {
      if (!wantServerCache || _qwenServerCache === false){
        const hit = await ttsCacheGet(key);
        if (hit) return hit;
        const { blob } = await qwenFetchBlob(base, text, cfg, ctrl.signal);
        ttsCachePut(key, blob).catch(() => {});
        return blob;
      }
      const { blob, cacheState } = await qwenFetchBlob(base, text, cfg, ctrl.signal);
      if (cacheState){
        _qwenServerCache = true;
      } else {
        _qwenServerCache = false;
        ttsCachePut(key, blob).catch(() => {});
      }
      return blob;
    })();
  };

  // 预取：边播边合，把"播放第 i 段"和"合成第 i+1 段"叠起来
  const jobs = new Map();
  const kick = (from) => {
    let n = 0;
    for (let i = from; i < items.length && n < QWEN_PREFETCH; i++){
      if (!items[i].text) continue;
      if (!jobs.has(i)){
        const p = synth(items[i].text);
        p.catch(() => {});       // 防止还没 await 就先 reject 触发 unhandledrejection
        jobs.set(i, p);
      }
      n++;
    }
  };

  try {
    kick(0);
    for (let i = 0; i < items.length; i++){
      if (ctrl.signal.aborted) return false;
      if (items[i].pause){
        // 跳过旁白时留出"人眼扫完这段"的时间
        await delay(items[i].pause);
        continue;
      }
      kick(i);
      const blob = await jobs.get(i);
      jobs.delete(i);
      if (ctrl.signal.aborted) return false;
      // 播完（或被 stop 打断）才继续下一段；被打断返回 false
      if (!(await playBlob(blob, rate))) return false;
    }
    return true;
  } catch (e){
    if (ctrl.signal.aborted) return false;
    let msg = String(e?.message || e);
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) msg = await qwenHint(base, e);
    toast("Qwen TTS 失败：" + msg.slice(0, 200), "err");
    return false;
  } finally {
    if (_speakAbort === ctrl) _speakAbort = null;
    jobs.forEach(p => p.catch(() => {}));
  }
}

/* ============== 统一入口 ============== */
/**
 * 朗读一段文本
 * @param {string} text
 * @param {object} [opts]
 * @param {Function} [opts.onFirstAudio] 第一声真正响起时调用一次
 *        （本机 Qwen 合成前要加载模型，点了之后可能要等几秒才有声，
 *          UI 靠这个回调把"合成中"换成"播放中"）
 * @returns {Promise<boolean>} true=播完；false=被打断或失败
 */
export async function speak(text, opts = {}){
  if (!text || !text.trim()) return false;
  const cfg = loadTtsCfg();
  _onFirstAudio = typeof opts.onFirstAudio === "function" ? opts.onFirstAudio : null;
  try {
    const segs = splitForSpeech(text, cfg);
    const spokens = segs.filter(s => s.speak);
    if (!spokens.length){
      toast(cfg.ttsMode === "dialogue" ? "这条消息里全是旁白，没有对白可读" : "没有可朗读的内容");
      return false;
    }
    // 只有 qwen 那条链需要"旁白留停顿"；另外三种整段丢给服务端，停顿交给标点
    if (cfg.provider === "qwen") return await speakQwen(segs, cfg);

    const joined = spokens.map(s => s.speak).join("\n");
    if (cfg.provider === "openai") return await speakOpenAI(joined, cfg);
    if (cfg.provider === "local") return await speakLocal(joined, cfg);
    return await speakBrowser(joined, cfg);
  } finally {
    _onFirstAudio = null;
  }
}

/** 停止当前朗读（浏览器合成、网络音频、在途请求一起停） */
export function stop(){
  _onFirstAudio = null;
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (_speakAbort){ try { _speakAbort.abort(); } catch {} _speakAbort = null; }
  releaseAudio();
}

/** 测试 TTS 配置是否可用 */
export async function testSpeak(){
  return speak("你好，这是 airp 的 TTS 测试。如果你听到这段话，说明配置成功了。");
}

/** 清掉 markdown 标记（避免朗读"星星星星"） */
function cleanMarkdownForTts(s){
  return String(s)
    .replace(/```[\s\S]*?```/g, "（代码段）")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^>\s*/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 把正文拆成「要读的句子」和「要停顿的空档」。
 *
 * 预设里规定：动作、神态、环境描写用 *斜体*，角色对话直接写不加引号。
 * 所以「只读对白」= 跳过 *…* 里的内容，但按字数留一段安静时间，
 * 让眼睛有时间扫完那几行旁白（否则人物会像在抢台词）。
 * @returns {Array<{speak?:string, pause?:number}>}
 */
export function splitForSpeech(text, cfg = loadTtsCfg()){
  const raw = cleanMarkdownForTts(text);
  if (cfg.ttsMode !== "dialogue") return [{ speak: raw }];

  const src = String(text || "");
  const out = [];
  const re = /\*([^*\n]{1,400})\*/g;
  let last = 0, m;
  const pushSpeak = (chunk) => {
    const s = cleanMarkdownForTts(chunk);
    if (s.trim()) out.push({ speak: s });
  };

  while ((m = re.exec(src))){
    pushSpeak(src.slice(last, m.index));
    const narr = cleanMarkdownForTts(m[1]).trim();
    if (narr){
      // 按 120ms/字折算扫视时间，单次封顶 1.5 秒（再久会以为卡住）
      out.push({ pause: Math.min(1500, Math.max(300, narr.length * 120)) });
    }
    last = m.index + m[0].length;
  }
  pushSpeak(src.slice(last));

  // 一行斜体都没有（比如 novel 预设不用星号）→ 原样整段读，别把人读哑了
  return out.some(s => s.speak) ? out : [{ speak: raw }];
}
