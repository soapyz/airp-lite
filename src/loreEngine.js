// loreEngine.js - 世界书引擎
// 关键词扫描 → 正则 → constant → 递归扫描 → token 预算截断 → 生成注入文本
//
// 相比初版补齐了两块 SillyTavern 的核心能力：
//   1. useRegex   条目可作为正则表达式匹配（支持 /pattern/flags 写法，也兼容裸正则）
//   2. 递归扫描   命中条目的**内容**会再次参与扫描，触发新条目（最多 N 层，防无限循环）
// 另外修正：常驻条目改为优先级最高，即使超预算也保留（设定锚点比预算更关键）。
import { estimateTokens } from "./utils.js";

const MAX_RECURSION_DEPTH = 3;

/** 把用户写的关键字/正则编译成匹配器 */
function buildMatcher(entry){
  const keys = (entry.keys || []).filter(k => k != null && String(k).length > 0).map(String);
  if (keys.length === 0) return null;

  if (!entry.useRegex){
    // 普通关键词：子串匹配（不区分大小写），保持初版行为
    const lowered = keys.map(k => k.toLowerCase());
    return text => {
      const low = text.toLowerCase();
      return lowered.find(k => low.includes(k)) || null;
    };
  }

  // 正则模式：逐个尝试，编译失败的跳过（不因一条坏正则废掉整本世界书）
  const regexes = [];
  for (const raw of keys){
    const parsed = parseRegexLiteral(raw);
    try {
      regexes.push({ raw, re: new RegExp(parsed.source, parsed.flags) });
    } catch (e){
      console.warn("[lore] 正则编译失败，已跳过：", raw, e.message);
    }
  }
  if (regexes.length === 0) return null;
  return text => {
    for (const { raw, re } of regexes){
      re.lastIndex = 0;   // 带 g 标志时必须重置，否则连续调用结果会跳
      if (re.test(text)) return raw;
    }
    return null;
  };
}

/** 支持 /pattern/flags 写法，也兼容直接写 pattern */
function parseRegexLiteral(raw){
  const s = String(raw).trim();
  if (s.length > 2 && s.startsWith("/")){
    const lastSlash = s.lastIndexOf("/");
    if (lastSlash > 0){
      const src = s.slice(1, lastSlash);
      let flags = s.slice(lastSlash + 1);
      // 去掉不支持的标志，避免 SyntaxError
      flags = flags.replace(/[^gimsuy]/g, "");
      if (!flags.includes("i")) flags += "i";   // 世界书默认忽略大小写
      return { source: src, flags };
    }
  }
  return { source: s, flags: "i" };
}

/**
 * 扫描文本，返回命中的 lorebook 条目
 * @param {string} text 要扫描的文本（通常是 history 末尾 + 当前用户输入）
 * @param {Object} lorebook 归一化后的 lorebook
 * @param {Object} [opts] { allowRecursion?: boolean }
 * @returns {Object} { entries, injectedText, totalTokens, recursionUsed }
 */
export function scan(text, lorebook, opts = {}){
  if (!lorebook || !Array.isArray(lorebook.entries)){
    return { entries: [], injectedText: "", totalTokens: 0, recursionUsed: 0 };
  }
  const enabled = lorebook.entries.filter(e => e.enabled);
  const allowRecursion = opts.allowRecursion !== false && !!lorebook.recursiveScanning;

  // 预编译匹配器
  const matchers = new Map();
  for (const e of enabled){
    const m = buildMatcher(e);
    if (m) matchers.set(e.id, m);
  }

  const hitMap = new Map();   // id -> { entry, matchedBy }
  const scanText = String(text || "");

  // ---- 第 0 轮：常驻 + 关键词/正则 ----
  for (const e of enabled){
    if (e.constant){
      hitMap.set(e.id, { entry: e, matchedBy: "constant" });
      continue;
    }
    const m = matchers.get(e.id);
    if (!m) continue;
    const k = m(scanText);
    if (k) hitMap.set(e.id, { entry: e, matchedBy: k });
  }

  // ---- 递归轮：把已命中条目的内容并入扫描文本，触发新条目 ----
  let depth = 0;
  if (allowRecursion){
    while (depth < MAX_RECURSION_DEPTH){
      const before = hitMap.size;
      // 把已命中条目内容并入扫描文本
      const addText = Array.from(hitMap.values())
        .map(h => h.entry.content || "")
        .join("\n");
      const merged = scanText + "\n" + addText;
      for (const e of enabled){
        if (hitMap.has(e.id)) continue;
        const m = matchers.get(e.id);
        if (!m) continue;
        const k = m(merged);
        if (k){ hitMap.set(e.id, { entry: e, matchedBy: k + "（递归）" }); }
      }
      depth++;
      if (hitMap.size === before) break;   // 没有新命中，停
    }
  }

  // ---- 排序：常驻优先 → insertionOrder ----
  const hits = Array.from(hitMap.values()).sort((a, b) => {
    const ca = a.entry.constant ? 0 : 1;
    const cb = b.entry.constant ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return (a.entry.insertionOrder || 0) - (b.entry.insertionOrder || 0);
  });

  // ---- token 预算截断 ----
  const budget = lorebook.tokenBudget || 2000;
  let used = 0;
  const kept = [];
  for (const h of hits){
    const t = estimateTokens(h.entry.content);
    // 常驻条目即使超预算也保留（设定锚点丢了比超预算更糟）
    if (used + t > budget && !h.entry.constant) continue;
    used += t;
    kept.push(h);
  }

  const injectedText = kept.length === 0 ? "" :
    "【世界书设定】\n" + kept.map(h =>
      `◆ ${h.entry.name}${h.matchedBy && h.matchedBy !== "constant" ? `（触发：${h.matchedBy}）` : ""}\n${h.entry.content}`
    ).join("\n\n");

  return {
    entries: kept.map(h => ({
      id: h.entry.id, name: h.entry.name,
      matchedBy: h.matchedBy, content: h.entry.content,
    })),
    injectedText,
    totalTokens: used,
    recursionUsed: depth,
  };
}

/**
 * 简化扫描：只返回哪些条目当前命中（用于图鉴高亮）
 * 走同一套匹配逻辑，保证图鉴显示和实际注入一致
 */
export function scanForHighlight(text, lorebook){
  const r = scan(text, lorebook, { allowRecursion: lorebook?.recursiveScanning });
  return new Set(r.entries.map(e => e.id));
}
