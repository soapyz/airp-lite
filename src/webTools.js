// webTools.js - 联网搜索适配层（provider 原生工具）
//
// 为什么需要这一层：
//   模型自己不能上网。能上网的只有两种可能 —— ① 服务商把搜索做在服务端，
//   客户端只在请求里"声明要用"，这是本文件负责的部分；② 客户端自己抓搜索结果
//   再拼进上下文（需要后端代理，纯静态页面会被 CORS 拦死，不在这一版）。
//
// 各家字段名不一致，而且 Chat Completions 协议上只有一部分是真能用的：
//   DeepSeek  tools:[{type:"deepseek_web_search"}]  —— 官方文档明确支持，唯一敢默认开的
//   OpenRouter plugins:[{id:"web"}]                —— 一个网关覆盖几十家模型，性价比最高
//   通义      enable_search:true                   —— 国内常用
//   其它      "试一次"策略：候选字段挨个试，成功即记住，失败永久记住别再试
//
// OpenAI 的 tools:[{type:"web_search"}] 属于 Responses API，Gemini 的 grounding 只在
// 原生 v1beta 通道 —— 在 /chat/completions 上都会 400，所以不写进表里，不做假功能。
//
// 计费：DeepSeek 官方明确「搜索、抓取本身不计费，只有 token 计费」，所以默认开启
// 不心疼；真正要心疼的是下面 _noWebTools 那套记忆，避免每条消息先吃一个 400。

const LS_NO = "airp_web_nofields";   // 被服务端明确拒过的 "base|model"
const LS_OK = "airp_web_okfield";    // 试成功的组合 "base|model" -> attempt id

/* ============== 小工具 ============== */

function lsGet(key, fallback){
  try {
    const s = localStorage.getItem(key);
    return s ? JSON.parse(s) : fallback;
  } catch { return fallback; }
}
function lsSet(key, val){
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

export const _noWebTools = new Set(lsGet(LS_NO, []));

function keyOf(cfg){
  return String((cfg && cfg.base) || "").replace(/\/+$/, "") + "|" + String((cfg && cfg.model) || "");
}

function hostOf(base){
  try { return new URL(String(base || "")).hostname.toLowerCase(); } catch { return ""; }
}

function rememberFail(key){
  _noWebTools.add(key);
  lsSet(LS_NO, Array.from(_noWebTools));
}

function rememberOk(key, id){
  const ok = lsGet(LS_OK, {});
  ok[key] = id;
  lsSet(LS_OK, ok);
}

/* ============== provider 能力表 ============== */
// 每条 attempts 是一个"候选字段组合"，按顺序试；id 用来记忆成功的那一个。
// 顺序不是随便排的：先试最可能被接受的，最后才是冷门的。

const PROVIDERS = [
  {
    id: "deepseek",
    match: h => /(^|\.)deepseek\.com$/.test(h),
    reminder: true,          // 支持 latest_reminder 日期注入
    attempts: [
      // Responses 风格的 {"type"} 先试；Chat Completions 文档没写死要不要 name，
      // 那就两条都备着，被拒一次之后记忆，不会反复试。
      { id: "ds-1", patch: () => ({ tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }] }) },
      { id: "ds-2", patch: () => ({ tools: [
        { type: "deepseek_web_search", name: "deepseek_web_search" },
        { type: "deepseek_read_url", name: "deepseek_read_url" },
      ] }) },
      { id: "ds-3", patch: () => ({ tools: [{ type: "deepseek_web_search" }] }) },
    ],
  },
  {
    id: "openrouter",
    match: h => /(^|\.)openrouter\.ai$/.test(h),
    reminder: false,
    attempts: [
      { id: "or-1", patch: () => ({ plugins: [{ id: "web" }] }) },
    ],
  },
  {
    id: "dashscope",
    match: h => /(^|\.)aliyuncs\.com$/.test(h),
    reminder: false,
    attempts: [
      { id: "dsq-1", patch: () => ({ enable_search: true }) },
    ],
  },
];

// 表里没有的 host：试一次，成本最低的那几个字段
const GENERIC_ATTEMPTS = [
  { id: "gen-tools", patch: () => ({ tools: [{ type: "web_search" }] }) },
  { id: "gen-opts", patch: () => ({ web_search_options: { search_context_size: "low" } }) },
  { id: "gen-search", patch: () => ({ enable_search: true }) },
  { id: "gen-plugins", patch: () => ({ plugins: [{ id: "web" }] }) },
];

/* ============== 能力判定（纯本地推断，零请求） ============== */

/**
 * @returns {{provider, supported, reminder, note, attempts:Array<{id,patch}>}}
 */
export function detectCaps(cfg){
  const h = hostOf(cfg && cfg.base);
  const hit = PROVIDERS.find(p => p.match(h));
  if (hit){
    return {
      provider: hit.id,
      supported: true,
      reminder: !!hit.reminder,
      note: "",
      attempts: hit.attempts,
    };
  }
  if (!h){
    return { provider: "unknown", supported: false, reminder: false, note: "API 地址无法解析", attempts: [] };
  }
  // 未收录的服务商一律不注入 latest_reminder。
  // 曾经按模型名兜底（含 deepseek 就注入），但实测这类网关（如国家超算互联网）
  // 返回 400 时**不带 CORS 头**，浏览器根本读不到状态码，只会得到
  // "TypeError: Failed to fetch" —— 靠 status===400 判断的剥离逻辑永远不会触发，
  // 结果是整条对话永久失败。宁可没有日期，也不能让链路断掉。
  return {
    provider: "generic",
    supported: true,
    reminder: false,
    note: "未收录的服务商：仅在「联网搜索」设为开时才尝试联网字段",
    attempts: GENERIC_ATTEMPTS,
  };
}

/** 当前模式：off / auto / on（老配置没有这个字段时按 auto） */
export function webMode(cfg){
  const m = cfg && cfg.webSearch;
  return m === "off" || m === "on" ? m : "auto";
}

/**
 * 返回本次请求可以尝试的字段组合列表。
 * 空数组 = 不要发任何联网字段（关掉了 / 服务商明确不支持 / 之前被拒过）。
 */
export function attemptsFor(cfg){
  const caps = detectCaps(cfg);
  const mode = webMode(cfg);
  if (mode === "off") return [];
  if (!caps.supported) return [];
  // "auto" 的语义是「只在已知支持的服务商上自动开」。
  // 未收录的服务商在 auto 下不发任何联网字段 —— 原因同上：很多网关的 400
  // 响应缺少 CORS 头，浏览器拿不到状态码，无法自动降级，只能一直失败。
  // 用户确实想试，就把设置改成「开」，那是明确的知情选择。
  if (mode === "auto" && caps.provider === "generic") return [];
  const key = keyOf(cfg);
  if (_noWebTools.has(key)) return [];
  // 记住过成功组合就只试它，省掉每轮先撞墙
  const okId = lsGet(LS_OK, {})[key];
  if (okId){
    const only = caps.attempts.filter(a => a.id === okId);
    if (only.length) return only;
  }
  // "on" 表示"我就想开，全套都试"；auto 只看第一家最可能的那个，别太折腾
  if (webMode(cfg) === "on") return caps.attempts;
  return caps.attempts.slice(0, 1);
}

/** 把某个 attempt 的 patch 实例化（值里没有依赖，直接深拷贝一次） */
export function patchOf(attempt){
  try { return attempt && attempt.patch ? attempt.patch() : {}; } catch { return {}; }
}

/** 设置面板要显示的一句话状态：这是谁、支不支持、是不是被拒过了 */
export function webState(cfg){
  const caps = detectCaps(cfg);
  return { ...caps, blocked: _noWebTools.has(keyOf(cfg)) };
}

/** 成功后登记，下次直接用它 */
export function markAttemptOk(cfg, attemptId){
  if (cfg && attemptId) rememberOk(keyOf(cfg), attemptId);
}

/** 全部尝试都失败：永久记住，别再折磨用户 */
export function markAllFailed(cfg){
  if (cfg) rememberFail(keyOf(cfg));
}

/** 设置里"重新尝试联网"用：清掉所有记忆 */
export function clearWebMemory(){
  _noWebTools.clear();
  try { localStorage.removeItem(LS_NO); localStorage.removeItem(LS_OK); } catch {}
}

/* ============== 日期注入（latest_reminder） ============== */

const WEEKDAY_CN = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

function pad2(n){ return n < 10 ? "0" + n : String(n); }

/**
 * DeepSeek 官方机制：一条 role:"latest_reminder" 的消息告诉模型"今天几号"。
 * 格式 `<date>,<weekday>,<location>,<platform>,<language>`，必须紧邻它所属的
 * user 消息之前 —— 注意 promptBuilder 会在 user 之后追加身份尾注与硬规则（也是
 * system 角色），所以不能简单 push 到末尾。
 */
export function injectReminder(messages, now){
  const d = now instanceof Date ? now : new Date();
  const line = [
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    WEEKDAY_CN[d.getDay()],
    "",          // 所在地留空：不泄露用户位置，模型也不依赖它
    "App",
    "中文",
  ].join(",");

  const list = Array.isArray(messages) ? messages.slice() : [];
  let idx = -1;
  for (let i = list.length - 1; i >= 0; i--){
    if (list[i] && list[i].role === "user"){ idx = i; break; }
  }
  if (idx < 0) return list;
  list.splice(idx, 0, { role: "latest_reminder", content: line });
  return list;
}

/* ============== 流式：工具事件 ============== */

/**
 * 一个 chunk 上可能挂着 server_tool_event（与 delta 并列），描述"这一步在搜什么/抓什么"。
 * 返回一句给 UI 的状态文案；没有就返回 null。
 */
export function readToolEvent(choice){
  const ev = choice && choice.server_tool_event;
  if (!ev || typeof ev !== "object") return null;
  const type = String(ev.type || "");
  const call = ev.call || {};
  const name = String(call.type || call.name || "");
  const kind = String(call.kind || "");

  if (type === "call_started"){
    if (/read_url|fetch/i.test(name) || kind === "read_link") return { type, status: "正在打开网页…" };
    if (/image/i.test(call?.action?.type || "")) return { type, status: "正在搜图…" };
    return { type, status: "正在联网搜索…" };
  }
  if (type === "call_completed"){
    const n = Array.isArray(call.sources) ? call.sources.length : 0;
    if (n) return { type, status: `找到 ${n} 条来源，正在整理…` };
    if (call.page) return { type, status: "网页已读取，正在整理…" };
    if (call.error) return { type, status: "这次搜索没成功，模型会自己决定怎么办…" };
    return { type, status: null };
  }
  if (type === "step_reasoning_done") return { type, status: null };
  return { type, status: null };
}

/* ============== 收尾：server_tool_calls + annotations ============== */

function pick(obj, keys){
  for (const k of keys){
    const v = obj && obj[k];
    if (v != null && (!Array.isArray(v) || v.length)) return v;
  }
  return null;
}

/**
 * 完整的 server_tool_calls 与 annotations 只在带 finish_reason 的那个 chunk 里发一次，
 * 但文档没写死挂在 delta / message / choice 顶层哪一层 —— 四个位置都看一眼，别赌。
 *
 * @returns {{calls:Array|null, citations:Array|null}}
 */
export function harvestFinal(choice, root){
  const holders = [choice && choice.delta, choice && choice.message, choice, root].filter(Boolean);
  let calls = null;
  let cites = null;
  for (const h of holders){
    if (!calls) calls = pick(h, ["server_tool_calls"]);
    if (!cites) cites = pick(h, ["annotations"]);
  }
  return { calls, citations: cites };
}

/* ============== 引用角标（码点安全） ============== */

function normalizeCitations(raw){
  if (!Array.isArray(raw)) return [];
  // 先按正文出现位置排序，编号才符合"从前往后 1,2,3"的直觉
  const flat = [];
  for (const a of raw){
    const c = (a && (a.url_citation || a)) || null;
    if (!c || !c.url) continue;
    flat.push({
      url: String(c.url),
      title: String(c.title || c.url),
      start: Number(c.start_index ?? 0) || 0,
      end: Number(c.end_index ?? 0) || 0,
    });
  }
  flat.sort((a, b) => a.start - b.start);

  const byUrl = new Map();
  const out = [];
  for (const c of flat){
    if (!byUrl.has(c.url)) byUrl.set(c.url, byUrl.size + 1);
    out.push({ ...c, n: byUrl.get(c.url) });
  }
  return out;
}

/**
 * 在正文里插入 [n] 角标。
 * 索引按 **Unicode 码点** 计（DeepSeek 文档明确），而 JS 字符串是 UTF-16 ——
 * 遇到 emoji 或生僻字（代理对）会差一位。用 Array.from 按码点切，天然对齐；
 * 再"从后往前"插入，前面的索引就不会被自身的插入挤位移。
 */
export function annotate(text, rawCitations){
  const list = normalizeCitations(rawCitations);
  const s = String(text == null ? "" : text);
  if (!list.length) return s;
  const cps = Array.from(s);
  for (let i = list.length - 1; i >= 0; i--){
    const at = Math.max(0, Math.min(list[i].end, cps.length));
    cps.splice(at, 0, `[${list[i].n}]`);
  }
  return cps.join("");
}

/** 给 UI 渲染"来源"列表用：按编号去重合并 */
export function buildSources(rawCitations){
  const list = normalizeCitations(rawCitations);
  const map = new Map();
  for (const c of list){
    if (map.has(c.n)) continue;
    let site = "";
    try { site = new URL(c.url).hostname.replace(/^www\./, ""); } catch {}
    map.set(c.n, { n: c.n, url: c.url, title: c.title, site });
  }
  return Array.from(map.values()).sort((a, b) => a.n - b.n);
}

/** 有没有引用（给 UI 判断要不要渲染来源块） */
export function hasCitations(raw){
  return normalizeCitations(raw).length > 0;
}
