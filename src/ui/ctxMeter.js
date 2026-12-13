// ui/ctxMeter.js - 上下文占用圆圈（仿 llama.cpp 控制台的 ctx 环）
//
// 数据来源：
//   est    —— chatEngine.estimateCurrentPromptTokens()，按字符估的 prompt 大小
//   limit  —— api.detectCtxLimit()：手填 > 本地 /props 探测 > 在线按模型名估算
//
// 为什么要分三档：本地 llama.cpp 的 n_ctx 是服务自己报的真值；在线 API
// 没有任何接口会告诉你"这个 key 的上下文窗口还剩多少"，只能按模型公开规格估。
// 估不到就**不画百分比**，只显示 token 数 —— 宁可少说，也不编一个假进度条。

import { detectCtxLimit } from "../api.js";
import { toast } from "../utils.js";

let info = { limit: null, source: "unknown" };
let est = 0;
let extra = "";
let pending = null;
let warnedAt = 0;

const SOURCE_LABEL = {
  manual: "手动设置",
  props: "本地服务 /props 探测",
  ollama: "Ollama /api/ps 探测",
  model: "按模型名估算",
  unknown: "未知（只显示用量，不画百分比）",
};

/** 拉一次上下文上限（切模型 / 保存 API 配置 / 重试时主动调） */
export async function refreshCtxLimit(force = false){
  // 并发去重：轮询和渲染可能同时触发，别打一串 /props
  if (pending) return pending;
  pending = (async () => {
    try { info = await detectCtxLimit({ force }); }
    catch { info = { limit: null, source: "unknown" }; }
    pending = null;
    paint();
    return info;
  })();
  return pending;
}

/** 更新已用 token（附带语言标签之类的尾注） */
export function updateCtxMeter(tokens, tag){
  if (Number.isFinite(tokens)) est = tokens;
  if (tag != null) extra = tag;
  paint();
}

export function getCtxInfo(){ return { ...info, est }; }

/**
 * 上下文接近上限时提醒一次（每 10 分钟最多一次）。
 * 超了之后再发消息，模型会开始丢最早的对话 —— 那比报错更隐蔽，
 * 所以到 90% 就先说一声，让人自己决定是开新对话还是调大上限。
 */
export function maybeWarnCtxFull(){
  const limit = Number(info.limit) > 0 ? Number(info.limit) : 0;
  if (!limit) return;
  const pct = (est / limit) * 100;
  if (pct < 90) return;
  if (Date.now() - warnedAt < 10 * 60 * 1000) return;
  warnedAt = Date.now();
  toast(
    `上下文已用到 ${pct >= 100 ? "100%+" : pct.toFixed(0) + "%"}（${est} / ${limit}）` +
    `，建议开新对话，或在 API 设置里提高上下文窗口`,
    "err"
  );
}

function fmtK(n){
  if (n == null) return "—";
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 10000) return Math.round(n / 1000) + "k";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(n));
}

function paint(){
  const el = document.getElementById("token-est");
  if (!el) return;

  const limit = Number(info.limit) > 0 ? Number(info.limit) : null;
  const pct = limit ? Math.min(100, (est / limit) * 100) : null;
  const rawPct = limit ? (est / limit) * 100 : null;

  const R = 8;
  const C = 2 * Math.PI * R;
  const dash = pct == null ? 0 : (pct / 100) * C;

  let lv = "unknown";
  if (pct != null){
    lv = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "ok";
  }

  const pctText = pct == null
    ? ""
    : (rawPct >= 100 ? "100%+" : rawPct.toFixed(rawPct < 10 ? 1 : 0) + "%");

  const main = limit
    ? `${pctText} · ${fmtK(est)} / ${fmtK(limit)}`
    : `${fmtK(est)} tok`;

  el.innerHTML =
    `<svg class="ctx-ring lv-${lv}" viewBox="0 0 24 24" width="19" height="19" aria-hidden="true">` +
      `<circle class="ctx-track" cx="12" cy="12" r="${R}"></circle>` +
      `<circle class="ctx-bar" cx="12" cy="12" r="${R}" ` +
        `stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${(C - dash).toFixed(2)}"></circle>` +
    `</svg>` +
    `<span class="ctx-text">${main}</span>` +
    (extra ? `<span class="ctx-extra">${extra}</span>` : "");

  const pctHint = pct == null ? "" :
    `\n已用 ${rawPct.toFixed(1)}%，剩 ${Math.max(0, limit - est)} tokens`;
  el.title =
    `上下文占用：${est} tokens · 上限 ${limit ? limit : "未知"}` + pctHint +
    `\n上限来源：${SOURCE_LABEL[info.source] || info.source}` +
    `\n（估算值随对话增长；超过 90% 建议开新对话或提高上限）`;
}
