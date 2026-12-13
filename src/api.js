// api.js - OpenAI 兼容 API 层
import { state, hasApi, isLocalEndpoint } from "./store.js";
import { toast, estimateTokens, stripThinkTags } from "./utils.js";
import {
  detectCaps, attemptsFor, patchOf, webMode,
  markAttemptOk, markAllFailed, injectReminder,
  readToolEvent, harvestFinal,
} from "./webTools.js";

/* ============== 上下文窗口（给圆圈进度条用） ==============
 *
 * 三档来源，优先级从高到低：
 *   1. 用户在 API 设置里手填的「上下文窗口」—— 一定对，永远优先
 *   2. 本地服务探测：llama.cpp 的 GET /props（带 n_ctx 真值）、Ollama 的 /api/ps
 *   3. 在线 API：只能按模型名猜一个公开规格，UI 会标「估算」
 *
 * 在线 API 不提供"当前会话还能塞多少"的接口，所以这一档永远是近似值；
 * 猜不到就返回 null，UI 只显示 token 数、不画百分比，绝不假装知道。
 */
const MODEL_CTX_HINTS = [
  [/(^|[^a-z])deepseek/i, 131072],
  [/gpt-4\.1|gpt-4o|gpt-4-turbo/i, 128000],
  [/^o[134](-|$)/i, 200000],
  [/claude/i, 200000],
  [/gemini/i, 1048576],
  [/qwen|qwq/i, 131072],
  [/kimi|moonshot/i, 262144],
  [/glm|chatglm/i, 131072],
  [/llama-?3|llama3/i, 131072],
  [/mistral|mixtral/i, 32768],
];

let _ctxCache = { key: "", at: 0, limit: null, source: "" };

function guessCtxByModel(model){
  const m = String(model || "");
  if (!m) return null;
  for (const [re, n] of MODEL_CTX_HINTS) if (re.test(m)) return n;
  return null;
}

/** 从 base 推出服务根地址（去掉末尾 /v1），llama.cpp 的 /props 挂在根上 */
function serverRoot(base){
  return String(base || "").replace(/\/+$/, "").replace(/\/v1$/i, "");
}

async function fetchJsonQuick(url, ms = 3500){
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/** 探本地服务的真实上下文长度。返回 {limit, source} 或 null */
async function probeLocalCtx(base){
  const root = serverRoot(base);
  // llama.cpp：/props 里 default_generation_settings.n_ctx 是当前槽位的真实值
  for (const url of [root + "/props", root + "/v1/props"]){
    const j = await fetchJsonQuick(url);
    if (!j) continue;
    const n = j.default_generation_settings?.n_ctx || j.n_ctx || j.nCtx;
    if (Number.isFinite(Number(n)) && Number(n) > 0){
      return { limit: Number(n), source: "props" };
    }
  }
  // Ollama：/api/ps 会回报已加载模型的 context_length
  for (const url of [root + "/api/ps", root + "/v1/api/ps"]){
    const j = await fetchJsonQuick(url);
    if (!j || !Array.isArray(j.models)) continue;
    const n = j.models.find(m => m && m.context_length)?.context_length;
    if (Number.isFinite(Number(n)) && Number(n) > 0){
      return { limit: Number(n), source: "ollama" };
    }
  }
  return null;
}

/**
 * 取当前配置的上下文上限。
 * @returns {Promise<{limit:number|null, source:"manual"|"props"|"ollama"|"model"|"unknown"}>}
 */
export async function detectCtxLimit(opts = {}){
  const cfg = state.apiCfg || {};
  const manual = Number(cfg.ctxSize);
  if (Number.isFinite(manual) && manual > 0) return { limit: manual, source: "manual" };

  const key = (cfg.base || "") + "|" + (cfg.model || "");
  const fresh = _ctxCache.key === key && Date.now() - _ctxCache.at < 60000;
  if (!opts.force && fresh) return { limit: _ctxCache.limit, source: _ctxCache.source };

  let out = { limit: null, source: "unknown" };
  if (cfg.base && isLocalEndpoint(cfg.base)){
    const probed = await probeLocalCtx(cfg.base);
    if (probed) out = probed;
  }
  if (!out.limit){
    const guess = guessCtxByModel(cfg.model);
    if (guess) out = { limit: guess, source: "model" };
  }
  _ctxCache = { key, at: Date.now(), limit: out.limit, source: out.source };
  return out;
}

// 外部（渲染层、测试）也可以从这里拿
export { stripThinkTags };

const DEFAULT_TIMEOUT = 60000;

/** 单调时钟（毫秒）。performance 在某些老环境里缺失，退化成 Date.now */
const now = () => (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();

/* ============== 消息结构归一化 ==============
 *
 * 为什么需要这一层（实测踩过的坑）：
 *   llama.cpp 的 chat template（Qwen3 / Llama3 / Gemma 等官方 jinja 模板）会做严格校验，
 *   只要 system 消息不是集中在开头，就直接返回 500：
 *     Error: Jinja Exception: System message must be at the beginning.
 *   报错原文在 template 第 85 行 raise_exception 那里，属于模板层硬校验，不是我们参数错。
 *
 *   而 airp 为了压制语言漂移，**故意**把 post_history_instructions 和语言硬约束
 *   作为最后一条 system 放在 user 之后（紧贴生成位置，权重最高）。
 *   这在 OpenAI / DeepSeek / 通义 上都正常工作，一到 llama.cpp 就整条请求 500，
 *   前端表现就是「发出去就显示生成失败」，一个字都不出。
 *
 * 归一化策略（strict）：
 *   1. 把所有开头的 system 合并成一条（保持"system 集中在开头"）
 *   2. 其余位置的 system 一律降级为 user —— 内容一个字不改，模型照样读得到，
 *      位置也仍然紧贴生成处，所以语言锁定的效果不受影响
 *   3. 合并相邻同角色消息，保证「严格交替」的模板也能过
 *
 * 非 strict 模式（云端 API）直接原样返回，保持原来的分层语义。
 */

/** 是否需要 "system 必须集中在开头" 的严格结构 */
export function needStrictSystem(cfg){
  const c = cfg || state.apiCfg || {};
  const mode = c.msgLayout || "auto";
  if (mode === "strict") return true;
  if (mode === "loose") return false;
  // auto：本地端点（llama.cpp / Ollama / LM Studio / vLLM）默认走严格模式。
  // 它们背后就是 llama.cpp 或同源的模板引擎，踩同一个坑的概率极高。
  return isLocalEndpoint(c.base);
}

/**
 * 把 messages 归一化成模板友好的结构。
 * 幂等：对已经归一化过的数组再跑一遍，结果不变。
 */
export function normalizeMessages(messages){
  if (!Array.isArray(messages) || !messages.length) return messages;

  // 1. 收集开头连续出现的 system
  const headSystem = [];
  let i = 0;
  for (; i < messages.length; i++){
    const m = messages[i];
    if (m && m.role === "system") headSystem.push(String(m.content ?? ""));
    else break;
  }
  const rest = messages.slice(i);

  // 2. 后面的 system 降级为 user；空内容直接丢
  const flat = [];
  for (const m of rest){
    if (!m) continue;
    const role = m.role === "system" ? "user" : m.role;
    const content = String(m.content ?? "");
    if (!content.trim() && role !== "assistant") continue;
    flat.push({ ...m, role, content });
  }

  // 3. 合并相邻同角色
  const merged = [];
  for (const m of flat){
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role){
      prev.content = prev.content ? prev.content + "\n\n" + m.content : m.content;
      if (m._lore && !prev._lore) prev._lore = m._lore;
    } else {
      merged.push({ ...m });
    }
  }

  const out = [];
  const sysText = headSystem.filter(t => t.trim()).join("\n\n");
  if (sysText.trim()) out.push({ role: "system", content: sysText });
  out.push(...merged);

  // 4. 兜底：模板通常要求第一条是 system 或 user，且不能以 assistant 开头
  if (!out.length) return [{ role: "user", content: "(空)" }];
  if (out[0].role === "assistant") out.unshift({ role: "user", content: "(继续)" });
  return out;
}

/** 把 messages 按当前配置归一化（供上层预览 / 发送共用） */
export function prepareMessages(messages){
  return needStrictSystem() ? normalizeMessages(messages) : messages;
}

/** 是不是「模板校验类」错误 —— 这类错误重试必然再错，纯浪费时间和额度 */
function isTemplateError(raw){
  const s = String(raw || "");
  // 注意不能写成 /chat_template/：那会把 "unknown field: chat_template_kwargs"
  // 这种「服务端不认字段」的 400 误判成模板校验错误，然后走错修复分支
  return /Jinja|chat template|chat_template\b|System message must be at the beginning/i.test(s);
}

/** 是不是「服务端不认识某个字段」—— 该剥字段，而不是改消息结构 */
function isUnknownFieldError(raw){
  return /unknown.*field|extra.*field|unrecognized|additional propert|not permitted|不支持.*字段/i.test(String(raw || ""));
}

/**
 * 是不是「联网字段」被拒。
 * 必须单独判定：否则 tools 被拒时会被上面的 isUnknownFieldError 抢走，
 * 跑去剥 chat_template_kwargs，白试一轮还修错了地方。
 */
function isWebFieldError(msg, raw){
  const s = String(msg || "") + " " + String(raw || "");
  return /tools?\b|tool_choice|web_search|enable_search|plugins?\b|server_tool/i.test(s);
}


class ApiError extends Error {
  constructor(message, status, raw){
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.raw = raw;
  }
}

/* ============== 请求中断（「停止生成」用） ==============
 * 所有在途请求的 controller 都存在这里，abortCurrent() 一次性掐断。
 * 用 Set 而不是单个变量：语言纠偏会串行发两次请求，必须都能停。
 */
const _activeCtrls = new Set();

/** 哪些 base 明确拒绝 chat_template_kwargs（避免每条消息都先 400 再重试） */
const _noTemplateKwargs = new Set();

/** 中断所有在途请求 */
export function abortCurrent(){
  for (const c of _activeCtrls){
    try { c.abort(); } catch {}
  }
  _activeCtrls.clear();
}

/** 是否「用户主动停止」造成的错误 */
export function isAbortError(e){
  if (!e) return false;
  if (e.name === "AbortError") return true;
  return /\babort(ed)?\b/i.test(String(e.message || ""));
}

/**
 * 调用 LLM（OpenAI 兼容协议）
 * @param {Array} messages OpenAI 格式消息数组
 * @param {Object} opts { temperature, maxTokens, stream, onChunk, onStats, json, timeout, retries }
 * @returns {Promise<string>} 累计正文（保持原契约不变，8 处调用点无需改动）
 */
export async function callLLM(messages, opts = {}){
  const cfg = state.apiCfg;
  if (!cfg || !cfg.base) throw new ApiError("未配置 API 地址", 0);
  if (!hasApi(cfg)) throw new ApiError("未配置 API Key", 0);

  // 精简版（托管在 https 静态站上）只能连 https 接口：浏览器会把指向
  // http:// 私有网段的请求当混合内容直接拦掉，控制台报错但页面看不出原因。
  // 与其让用户猜，不如提前把话说清楚。主版本（本地 http 服务）不受影响。
  const isLite = typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-airp-lite") === "1";
  if (isLite && !/^https:/i.test(String(cfg.base))){
    throw new ApiError(
      "精简版运行在 https 页面上，只能填 https:// 开头的 API 地址；" +
      "本地模型的 http:// 地址会被浏览器当混合内容拦掉（想用本地模型请用电脑版）。",
      0
    );
  }

  const url = cfg.base.replace(/\/+$/, "") + "/chat/completions";
  const strict = needStrictSystem(cfg);
  const finalMessages = strict ? normalizeMessages(messages) : messages;

  // 流式总开关集中在这里：8 个调用点各自写死了 stream:true，
  // 与其挨个改，不如在这里统一收口，设置里一关就全关。
  // 没有 onChunk 时也不走流式 —— 否则 SSR 响应会被当成 JSON 解析，直接报错。
  const streamEnabled = cfg.streamEnabled !== false;
  const useStream = !!opts.stream && streamEnabled && !!opts.onChunk;

  // 思考模式开着时，思考 token 也算 max_tokens。上限给低了，模型经常
  // 想完就断，正文一个字没有 —— 用户看到的就是"思考完，然后什么都没了"。
  // 4096 只是天花板，不思考的模型根本用不到，不会多花钱。
  let maxTokens = opts.maxTokens || 1500;
  if (cfg.thinking === "on" && maxTokens < 4096) maxTokens = 4096;

  const body = {
    model: cfg.model,
    messages: finalMessages,
    temperature: opts.temperature != null ? opts.temperature : 0.85,
    max_tokens: maxTokens,
    stream: useStream,
  };
  if (opts.json) body.response_format = { type: "json_object" };
  // 只有流式需要显式要 usage；非流式响应体本来就带。
  // llama.cpp 还会在同一个包里附 timings（tok/s 真值），这是省钱又准确的做法。
  if (useStream && opts.includeUsage !== false) body.stream_options = { include_usage: true };

  // 思考模式：Qwen3 / DeepSeek-R1 这类模型用 chat_template_kwargs 控制。
  // "auto" 干脆不传，跟随模型自身默认行为。
  // 记住哪些服务端不认这个字段：认过一次之后就别再发，不然每条消息都要
  // 先吃一个 400 再重试，白白多一轮往返。
  const kwargsOk = !_noTemplateKwargs.has(String(cfg.base || ""));
  if (kwargsOk){
    if (cfg.thinking === "off") body.chat_template_kwargs = { enable_thinking: false };
    else if (cfg.thinking === "on") body.chat_template_kwargs = { enable_thinking: true };
  }
  // 打一行日志：以前"到底有没有发出去"完全不可见，只能靠猜
  console.debug(`[api] thinking=${cfg.thinking || "auto"} max_tokens=${maxTokens} stream=${useStream}`);

  /* ---- 联网搜索（provider 原生工具）----
   * 模型自己不能上网，能上网的是"服务端替它搜"。这里只做两件事：
   *   ① 在请求体里声明要用（各家字段名不同，全在 webTools.js 的表里）
   *   ② 把"今天几号"告诉它 —— 没有这条，被问"最近有什么新闻"时它连
   *      自己身处哪天都不知道，只能回一句"我无法联网"。
   */
  const caps = detectCaps(cfg);
  const wtAttempts = attemptsFor(cfg);
  let wtIdx = 0;
  const wtCur = () => (wtAttempts[wtIdx] || null);
  const applyWebFields = () => {
    // 重试前先擦掉上一组，避免两组字段叠在一起变成非法组合
    for (const k of ["tools", "web_search_options", "enable_search", "plugins"]) delete body[k];
    const cur = wtCur();
    if (cur) Object.assign(body, patchOf(cur));
  };
  applyWebFields();

  if (caps.reminder){
    // 日期与"要不要搜索"是两件事：就算把搜索关掉，也该知道自己身处哪天。
    body.messages = injectReminder(body.messages);
  }
  let reminderOn = !!caps.reminder;
  if (wtAttempts.length){
    console.debug(`[api] 联网 provider=${caps.provider} attempt=${wtCur().id} mode=${webMode(cfg)}`);
  }


  const timeout = opts.timeout || DEFAULT_TIMEOUT;
  const maxRetries = opts.retries != null ? opts.retries : 1;
  let lastErr = null;
  // 三个"自我修复"各只做一次，防止无限循环
  let forcedStrict = strict;
  let strippedTemplateKwargs = false;
  let strippedOnNetworkError = false;

  // 上限里预留"自我修复"的配额：模板归一 1 次、剥 chat_template_kwargs 1 次、
  // 剥 latest_reminder 1 次、联网字段换候选最多 N 次（N = 候选组数）。
  const repairBudget = 3 + Math.max(0, wtAttempts.length);
  for (let attempt = 0; attempt <= maxRetries + repairBudget; attempt++){
    try {
      const out = await _fetch(url, body, opts, timeout);
      // 这个组合能跑通 → 记住它，下次直接用它，不再从第一组开始撞
      if (wtCur()) markAttemptOk(cfg, wtCur().id);
      return out;
    } catch (e) {
      lastErr = e;
      // 用户点了「停止生成」：立刻退出，不重试、不报错
      if (isAbortError(e)) break;
      console.warn(`[api] 第 ${attempt + 1} 次尝试失败:`, e.message);

      // 浏览器把「服务端错误响应缺少 CORS 头」统一报成 TypeError: Failed to fetch，
      // 拿不到 status —— 于是下面所有按 e.status 判断的自愈分支全部失效，用户只能
      // 看到一句 "连接失败：Failed to fetch"。国家超算互联网这类网关正是如此：
      // 200 响应带 Access-Control-Allow-Origin，400 响应完全不带。
      // 对策：见到网络层失败就把我们额外加的两样东西依次剥掉再打一次。
      if (!e.status && !strippedOnNetworkError &&
          /Failed to fetch|NetworkError|Load failed|fetch failed/i.test(String(e.message || ""))){
        strippedOnNetworkError = true;
        const removed = [];
        if (wtCur()){
          wtIdx = wtAttempts.length;   // 必须先推到末尾：wtCur() 靠索引取值，
          markAllFailed(cfg);          // 否则 applyWebFields 会把字段又加回去
          applyWebFields();            // wtCur 已空 → 把联网字段全擦掉
          removed.push("联网字段");
        }
        if (reminderOn){
          reminderOn = false;
          body.messages = (body.messages || []).filter(m => m && m.role !== "latest_reminder");
          removed.push("日期注入");
        }
        if (removed.length){
          console.warn(`[api] 网络层失败（服务端错误响应无 CORS 头），剥掉 ${removed.join(" / ")} 后重试`);
          continue;
        }
      }

      // 模板层报错（system 位置 / jinja 校验）：先在本次调用内自动降级重试一次。
      // 云端 API 万一也是严格模板，这一步能救回来，用户无感。
      // 「未知字段」类 400 不算模板错误 —— 那是字段问题，走下面的剥字段逻辑。
      if (!isUnknownFieldError(e.message) && !isUnknownFieldError(e.raw) &&
          (isTemplateError(e.raw) || isTemplateError(e.message))){
        if (!forcedStrict){
          forcedStrict = true;
          body.messages = normalizeMessages(messages);
          console.warn("[api] 模板拒绝消息结构，自动改为严格结构重试");
          continue;
        }
        // 已经是最严格结构了还是报错 → 大概率是模型/template 本身的问题，如实上报
        throw new ApiError(
          "本地模型的对话模板拒绝了消息结构（system 无法集中到开头）。" +
          "原始报错：" + String(e.message).replace(/\s+/g, " ").slice(0, 200),
          e.status, e.raw
        );
      }

      // 日期注入被拒：中转网关可能不认 latest_reminder 这个 role。
      // 剥掉它再打一次（只做一次），宁可没有日期也别让整条消息失败。
      if (reminderOn && e.status === 400 &&
          /latest_reminder|unknown.*role|invalid.*role|role.*(not|invalid)/i.test(String(e.message) + " " + String(e.raw))){
        reminderOn = false;
        body.messages = (body.messages || []).filter(m => m && m.role !== "latest_reminder");
        console.warn("[api] 服务端不认 latest_reminder，剥掉日期注入重试");
        continue;
      }

      // 联网字段被拒（服务商不支持 / 字段名不对）：换下一组候选再打一次。
      // 全部试完还不行就永久记住这家不再尝试 —— 每条消息先吃一个 400 再重试，
      // 在手机上等于白等 1~3 秒，不能忍。
      if (wtCur() && e.status === 400 && isWebFieldError(e.message, e.raw)){
        const failedId = wtCur().id;
        wtIdx++;
        if (wtCur()){
          applyWebFields();
          console.warn(`[api] 联网字段 ${failedId} 被拒，改试 ${wtCur().id}`);
          continue;
        }
        markAllFailed(cfg);
        applyWebFields();      // 此时 wtCur() 为空 = 把联网字段全擦掉，退回纯对话
        console.warn("[api] 所有联网字段都被拒，该服务商不再尝试联网（设置里可重试）");
        continue;
      }

      // 有些服务商对未知字段零容忍，见到 chat_template_kwargs 直接 400。
      // 剥掉它再打一次：思考模式退化成"跟随模型默认"，但至少能出结果。
      if (!strippedTemplateKwargs && e.status === 400 && isUnknownFieldError(e.message)){
        strippedTemplateKwargs = true;
        delete body.chat_template_kwargs;
        _noTemplateKwargs.add(String(cfg.base || ""));
        console.warn("[api] 服务端不认识 chat_template_kwargs，剥掉该字段重试（之后不再发送）");
        continue;
      }

      // 4xx 客户端错误不重试（key 错/参数错），5xx/网络错误重试
      if (e.status && e.status >= 400 && e.status < 500) break;
      if (attempt < maxRetries) await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  // 走到这里还是 TypeError：说明服务端连一次成功响应都没给过。
  // 别再甩一句 "Failed to fetch" 让用户猜，把最可能的两条原因直接写清楚。
  if (lastErr && !lastErr.status &&
      /Failed to fetch|NetworkError|Load failed|fetch failed/i.test(String(lastErr.message || ""))){
    throw new ApiError(
      "连不上 API（浏览器没收到任何可用响应）。常见原因：" +
      "① 该服务商只对成功响应加跨域头，请求被拒时浏览器读不到具体原因；" +
      "② 代理 / VPN / 扩展拦截了该域名；③ 服务端暂时故障。" +
      "可以先在设置里把「联网搜索」设为关闭、把「消息结构」切成严格再试。" +
      "（原始报错：" + String(lastErr.message).slice(0, 60) + "）",
      0
    );
  }
  throw lastErr;
}

async function _fetch(url, body, opts, timeout){
  const ctrl = new AbortController();
  _activeCtrls.add(ctrl);
  const timer = setTimeout(() => ctrl.abort(), timeout);
  // 调用方也可以传自己的 signal（比如上层想更精细地控制）
  if (opts.signal){
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  const headers = { "Content-Type": "application/json" };
  // 本地服务（llama.cpp / Ollama 等）允许空 key，此时不发送 Authorization
  if (state.apiCfg.key && String(state.apiCfg.key).trim()){
    headers.Authorization = "Bearer " + state.apiCfg.key;
  }
  const t0 = now();
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    if (!resp.ok){
      const t = await resp.text().catch(() => "");
      let msg = `API ${resp.status}`;
      try {
        const j = JSON.parse(t);
        msg += "：" + (j.error?.message || j.message || t.slice(0, 150));
      } catch { msg += "：" + t.slice(0, 150); }
      throw new ApiError(msg, resp.status, t);
    }

    if (body.stream && opts.onChunk){
      return await _readStream(resp, opts.onChunk, opts.onStats);
    } else {
      const j = await resp.json();
      const m = j.choices?.[0]?.message || {};
      // 只取 content。旧代码是 `content || reasoning_content || reasoning`，
      // 思考吃满预算、content 为空时会把整段思考当正文返回 ——
      // 表现就是"关掉思考也没用，一大段独白"。宁可直接报错。
      const text = stripThinkTags(m.content || "");
      const reasoning = String(m.reasoning_content || m.reasoning || "");
      if (reasoning && opts.onReasoning) opts.onReasoning(reasoning);
      if (!text && reasoning.trim()){
        const err = new ApiError(
          "模型把输出预算全花在思考上了，正文是空的。" +
          "把「思考模式」设为关，或调大单次最大输出后再试。",
          400
        );
        // 带上思考内容：上层要把它留在气泡里给用户看，别让几百字推理凭空蒸发
        err.code = "THINKING_ONLY";
        err.reasoning = reasoning;
        throw err;
      }
      if (opts.onStats){
        // 非流式也要把联网产出带出来：server_tool_calls 挂在 message 上，
        // 引用挂在 message.annotations 上（没有引用时该字段不存在）。
        const h = harvestFinal({ message: m }, j);
        opts.onStats(buildStats({
          full: text, usage: j.usage, timings: j.timings,
          t0, tFirst: 0, tLast: 0, done: true,
          citations: h.citations, serverToolCalls: h.calls,
        }));
      }
      return text;
    }
  } finally {
    clearTimeout(timer);
    _activeCtrls.delete(ctrl);
  }
}

/**
 * 汇总一次生成的统计。三档精度：
 *   1. llama.cpp 的 timings —— 真值，连 prefill / 生成两段速度都有
 *   2. 云服务商的 usage   —— token 数真，速度自己按耗时算
 *   3. 什么都没有         —— 用 estimateTokens 估，标注 exact:false（UI 上显示 ≈）
 */
function buildStats({ full, usage, timings, t0, tFirst, tLast, done, citations, serverToolCalls }){
  const endT = tLast || now();
  const elapsedMs = Math.max(0, endT - t0);

  const promptTokens = usage?.prompt_tokens ?? null;
  let completionTokens = usage?.completion_tokens ?? null;
  const exact = completionTokens != null;
  if (completionTokens == null) completionTokens = estimateTokens(full || "");

  let genSpeed = timings?.predicted_per_second ?? null;
  const prefillSpeed = timings?.prompt_per_second ?? null;
  let speedApprox = false;
  if (genSpeed == null){
    // 有首字时刻就用"首字→末字"这段，它更接近纯生成速度（不含排队/预填充）
    const span = (tFirst && tLast && tLast > tFirst) ? (tLast - tFirst) : elapsedMs;
    if (span > 0 && completionTokens > 0){
      genSpeed = completionTokens / (span / 1000);
      speedApprox = true;
    }
  }

  return {
    promptTokens,
    completionTokens,
    totalTokens: usage?.total_tokens ?? (promptTokens != null ? promptTokens + completionTokens : null),
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? null,
    prefillSpeed,
    genSpeed,
    speedApprox,
    firstTokenMs: tFirst ? Math.round(tFirst - t0) : null,
    elapsedMs: Math.round(elapsedMs),
    exact,
    done: !!done,
    // 联网产出的两样东西随统计一起走：引用给 UI 渲染角标与来源列表，
    // server_tool_calls 必须下一轮原样回传（DeepSeek 靠里面的 signature
    // 还原"上一轮读过哪些网页"，丢了就少一块上下文）。
    citations: citations && citations.length ? citations : undefined,
    serverToolCalls: serverToolCalls && serverToolCalls.length ? serverToolCalls : undefined,
  };
}

/* ============== 思考标签过滤 ==============
 * 有的服务端不把思考拆到 reasoning_content，而是原样留在 content 里
 * （llama.cpp 设 reasoning_format=none 时就是这样）。两个出口各处理一次：
 * 流式用状态机（跨块的半个标签也能正确切），非流式与历史渲染用正则。
 */
function createThinkFilter(){
  const OPEN = "<think>", CLOSE = "</think>";
  let hold = "", inThink = false, thinking = "";

  // s 的尾部有多少字符可能是 tag 的开头（要留给下一块），没有返回 -1
  const pendLen = (s, tag) => {
    for (let k = Math.min(tag.length - 1, s.length); k > 0; k--){
      if (s.endsWith(tag.slice(0, k))) return k;
    }
    return -1;
  };

  return {
    get thinking(){ return thinking; },
    push(chunk){
      let out = "";
      let s = hold + chunk;
      hold = "";
      // guard 只是防呆，正常文本走不到上限
      for (let guard = 0; guard < 100000 && s.length; guard++){
        if (inThink){
          const i = s.indexOf(CLOSE);
          if (i === -1){
            const k = pendLen(s, CLOSE);
            if (k > 0){ thinking += s.slice(0, s.length - k); hold = s.slice(s.length - k); }
            else thinking += s;
            s = "";
          } else {
            thinking += s.slice(0, i);
            s = s.slice(i + CLOSE.length);
            inThink = false;
          }
        } else {
          const i = s.indexOf(OPEN);
          if (i === -1){
            const k = pendLen(s, OPEN);
            if (k > 0){ out += s.slice(0, s.length - k); hold = s.slice(s.length - k); }
            else out += s;
            s = "";
          } else {
            out += s.slice(0, i);
            s = s.slice(i + OPEN.length);
            inThink = true;
          }
        }
      }
      return out;
    },
    flush(){
      const rest = hold;
      hold = "";
      return inThink ? "" : rest;   // 标签没闭合 → 全部算思考，不吐正文
    },
  };
}

async function _readStream(resp, onChunk, onStats){
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "", full = "", reasoning = "";
  // 有些服务端（llama.cpp 的 reasoning_format=none、部分自建网关）不把思考拆到
  // reasoning_content，而是原样留在 content 里。这里逐块过滤，让气泡永远只拿到正文。
  const think = createThinkFilter();
  const t0 = now();
  let tFirst = 0, tLast = 0;
  let usage = null, timings = null;
  let lastEmit = 0;
  // 联网产出：引用角标与 server_tool_calls（后者要回传给下一轮）
  let citations = null, serverToolCalls = null;
  let toolStatus = null;
  // 墨水屏上一次重绘要几百毫秒，逐 token 刷等于整屏狂闪。
  // 只在精简版里节流；电脑版维持原样，不改变已验证的手感。
  const uiThrottle = (typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-airp-lite") === "1") ? 900 : 0;
  let lastUi = 0;

  const pushText = (chunk, force) => {
    const t = now();
    if (!force && uiThrottle && t - lastUi < uiThrottle) return;
    lastUi = t;
    onChunk(chunk, full, { reasoning: reasoning || think.thinking, status: toolStatus });
  };

  const emit = (force) => {
    if (!onStats) return;
    const t = now();
    // 节流 250ms：每个 token 都刷一次会让数字疯狂跳动，反而看不清
    if (!force && t - lastEmit < 250) return;
    lastEmit = t;
    onStats(buildStats({ full, usage, timings, t0, tFirst, tLast, done: false, citations, serverToolCalls }));
  };

  while (true){
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines){
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);

        // 【顺序很关键】usage / timings 在"收尾包"里，而收尾包的 choices 是空数组。
        // 以前这里先取 delta、为空就 continue，整个收尾包被丢掉，token 统计永远拿不到。
        if (j.usage) usage = j.usage;
        if (j.timings) timings = j.timings;

        const choice = j.choices?.[0];

        /* 联网过程事件挂在 choice 上与 delta 并列，而且这一步可能压根没有 delta
         * （只有"开始搜/搜完了"）。必须放在下面的 delta 判定之前，否则搜索状态
         * 全被丢掉，用户看到的还是"卡住不动"。
         */
        if (choice){
          const ev = readToolEvent(choice);
          if (ev && ev.status){
            toolStatus = ev.status;
            onChunk("", full, { reasoning: reasoning || think.thinking, status: toolStatus });
          }
          // 完整的工具调用与引用只在收尾包里发一次，但文档没写死挂在哪一层 ——
          // harvestFinal 四个位置都看一眼。
          const h = harvestFinal(choice, j);
          if (h.calls) serverToolCalls = h.calls;
          if (h.citations) citations = h.citations;
        }

        const delta = choice?.delta;
        if (!delta) continue;

        const t = now();
        // 思考内容：DeepSeek / llama.cpp(--reasoning-format deepseek) / vLLM 都会发这个字段。
        // 只累加不显示 —— 但必须通知上层，否则用户看到的是"一直空白，以为卡死"。
        const r = delta.reasoning_content || delta.reasoning;
        if (r){
          reasoning += r;
          if (!tFirst) tFirst = t;   // 思考阶段也算首字，否则首字延迟会被算成好几秒
          pushText("", false);
          continue;
        }
        const d = delta.content || "";
        if (d){
          if (!tFirst) tFirst = t;
          tLast = t;
          const visible = think.push(d);
          // 整块都是思考标签时 visible 为空，别刷 UI（否则气泡会闪一下又收回）
          if (visible){
            full += visible;
            pushText(visible, false);
            emit(false);
          }
        }
      } catch {}
    }
  }
  const tail = think.flush();
  if (tail){
    full += tail;
    pushText(tail, true);
  }
  if (onStats) onStats(buildStats({ full, usage, timings, t0, tFirst, tLast, done: true, citations, serverToolCalls }));
  // 正文一个字都没有、但确实产生了思考 → 是预算被吃光，不是模型沉默。
  // 如实报错，绝不把思考当正文（那是"关掉思考也没用"的真正成因）。
  if (!full.trim() && (reasoning.trim() || think.thinking.trim())){
    const err = new ApiError(
      "模型把输出预算全花在思考上了，正文是空的。" +
      "把「思考模式」设为关，或调大单次最大输出后再试。",
      400
    );
    err.code = "THINKING_ONLY";
    err.reasoning = reasoning || think.thinking;
    throw err;
  }
  return full;
}

/** 测试 API 连接 */
export async function testApi(){
  if (!hasApi()){
    toast("请先填 API Key（本地服务可留空，但要填地址）", "err");
    return false;
  }
  toast("测试连接中…");
  try {
    // 用两条消息做测试：一条 system + 一条 user，能顺带验证 chat template 是否接受
    const out = await callLLM(
      [
        { role: "system", content: "你在做连通性测试。" },
        { role: "user", content: "只回复两个字：在线" },
      ],
      { maxTokens: 10, temperature: 0, retries: 0 }
    );
    toast("连接成功：" + out.slice(0, 20), "ok");
    return true;
  } catch (e) {
    // 模板类错误给更明确的指引 —— 这是本地模型最常见的坑
    if (isTemplateError(e.raw) || isTemplateError(e.message)){
      toast(
        "连接通了，但这个模型的 chat template 拒绝了 system 消息结构。" +
        "请到 API 设置把「消息结构」切成「严格」再试。",
        "err"
      );
    } else {
      toast("连接失败：" + e.message.slice(0, 80), "err");
    }
    return false;
  }
}
