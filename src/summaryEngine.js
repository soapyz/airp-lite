// summaryEngine.js - 真摘要（把"前情提要"从碎片拼接换成 LLM 摘要）
//
// 触发时机：与故事状态记账**合并为同一次调用**，避免每轮多发一个请求。
// 原则：
//   - 每 N 轮才更新一次（默认 10 轮），不是每轮都摘要
//   - 只在历史条数超出 historyTail 时才需要，短对话不浪费额度
//   - 失败静默，不影响主流程
//   - 摘要结果存卡片扩展 data.extensions.historySummary，随卡片一起导出

import { state, loadCard, saveCard, hasApi } from "./store.js";
import { callLLM } from "./api.js";
import { getActivePreset } from "./presetManager.js";
import { extractJson } from "./utils.js";

const DEFAULT_EVERY_TURNS = 10;

/** 取摘要配置 */
function cfg(card){
  const c = card?.data?.extensions?.summaryCfg || {};
  return {
    enabled: c.enabled !== false,
    everyTurns: c.everyTurns || DEFAULT_EVERY_TURNS,
  };
}

/** 是否需要更新摘要 */
export function shouldUpdateSummary(cardId){
  const card = loadCard(cardId);
  if (!card) return false;
  const c = cfg(card);
  if (!c.enabled) return false;

  const tail = getActivePreset()?.historyTail || 20;
  const hist = state.session.history;
  // 历史还没超出"保留尾部"的量，根本用不到摘要
  if (hist.length <= tail) return false;

  const s = card.data.extensions?.historySummary;
  const covered = s?.coveredCount || 0;
  const uncovered = hist.length - tail - covered;
  return uncovered >= c.everyTurns;
}

/**
 * 生成/更新摘要
 * @returns {Promise<boolean>}
 */
export async function updateSummary(cardId){
  const card = loadCard(cardId);
  if (!card) return false;
  if (!hasApi()) return false;

  const tail = getActivePreset()?.historyTail || 20;
  const hist = state.session.history;
  const cut = hist.length - tail;
  if (cut <= 0) return false;

  const prev = card.data.extensions?.historySummary;
  const from = prev?.coveredCount || 0;
  const chunk = hist.slice(from, cut);
  if (chunk.length === 0) return false;

  const userName = getActivePreset()?.userName || "你";
  const charName = card.data.name || "角色";

  const chunkText = chunk.map(m => {
    const who = m.role === "user" ? userName : m.role === "assistant" ? charName : "旁白";
    return `【${who}】${(m.content || "").slice(0, 500)}`;
  }).join("\n");

  const sys = `你是一个剧情摘要员。把下面这段角色扮演对话压缩成一份**高信息密度**的前情提要。

【已有前情提要】（可能为空）
${prev?.text || "（无）"}

【需要并入的新剧情】
${chunkText}

【要求】
- 输出 120-220 字的连贯中文段落，不要分点、不要标题
- 保留：关键事件、人物关系变化、承诺与伏笔、地点与时间推进
- 丢弃：纯气氛描写、重复的对白、客套话
- 用第三人称叙述（"他/她/角色名"），不要写"你"
- 必须把【已有前情提要】的内容也融进去，形成一份完整摘要（不是增量）
- 只输出摘要正文，不要任何前后缀`;

  try {
    let full = "";
    await callLLM([
      { role: "system", content: sys },
      { role: "user", content: "请输出合并后的完整摘要：" },
    ], {
      stream: true,
      temperature: 0.3,
      maxTokens: 400,
      onChunk: (d, f) => { full = f; },
    });
    const text = String(full || "").trim();
    if (text.length < 20) return false;

    if (!card.data.extensions) card.data.extensions = {};
    card.data.extensions.historySummary = {
      text,
      coveredCount: cut,
      updatedAt: Date.now(),
    };
    saveCard(card);
    return true;
  } catch (e){
    console.warn("[summary] 更新失败", e);
    return false;
  }
}

/** 清除摘要（清空对话时调用） */
export function clearSummary(cardId){
  const card = loadCard(cardId);
  if (!card) return;
  if (card.data.extensions?.historySummary){
    delete card.data.extensions.historySummary;
    saveCard(card);
  }
}

/**
 * 与故事状态记账合并成一次调用（省一半请求）
 * 把"更新摘要"和"更新故事状态"的要求放进同一个 prompt，一次拿回两个 JSON 字段。
 */
export async function updateSummaryAndStory(cardId){
  const card = loadCard(cardId);
  if (!card) return false;

  const tail = getActivePreset()?.historyTail || 20;
  const hist = state.session.history;
  const cut = hist.length - tail;
  if (cut <= 0) return false;

  const prevSummary = card.data.extensions?.historySummary;
  const from = prevSummary?.coveredCount || 0;
  const chunk = hist.slice(from, cut);
  if (chunk.length === 0) return false;

  const st = card.data.extensions?.storyState;
  const stEnabled = st?.enabled;
  if (!stEnabled){
    // 没开故事状态就只更新摘要
    return updateSummary(cardId);
  }

  const userName = getActivePreset()?.userName || "你";
  const charName = card.data.name || "角色";
  const chunkText = chunk.map(m => {
    const who = m.role === "user" ? userName : m.role === "assistant" ? charName : "旁白";
    return `【${who}】${(m.content || "").slice(0, 500)}`;
  }).join("\n");

  const sys = `你是剧情记录员。读下面的新剧情，同时完成两件事，输出一个 JSON。

【已有前情提要】
${prevSummary?.text || "（无）"}

【当前故事状态】
时间：${st.time || "（未记录）"}
地点：${st.place || "（未记录）"}
随身物品：${(st.items || []).join("、") || "（未记录）"}
在场人物：${(st.npcs || []).join("、") || "（未记录）"}

【新剧情】
${chunkText}

输出 JSON（不要任何其他文字）：
{
  "summary": "把已有前情提要与新剧情融成一份 120-220 字连贯摘要，第三人称，保留关键事件/关系变化/伏笔",
  "time": "更新后的时间",
  "place": "更新后的地点",
  "items": ["道具"],
  "npcs": ["人物A(状态)"]
}

要求：没变化的字段保持原值；不要瞎编。`;

  try {
    let full = "";
    await callLLM([
      { role: "system", content: sys },
      { role: "user", content: "请输出 JSON：" },
    ], {
      stream: true,
      temperature: 0.3,
      maxTokens: 600,
      onChunk: (d, f) => { full = f; },
    });
    const json = extractJson(full);
    if (!json) return false;

    if (!card.data.extensions) card.data.extensions = {};
    if (typeof json.summary === "string" && json.summary.trim().length > 20){
      card.data.extensions.historySummary = {
        text: json.summary.trim(),
        coveredCount: cut,
        updatedAt: Date.now(),
      };
    }
    if (stEnabled){
      if (typeof json.time === "string" && json.time && !json.time.includes("未记录")) st.time = json.time;
      if (typeof json.place === "string" && json.place && !json.place.includes("未记录")) st.place = json.place;
      if (Array.isArray(json.items)) st.items = json.items.filter(s => typeof s === "string" && s).slice(0, 10);
      if (Array.isArray(json.npcs)) st.npcs = json.npcs.filter(s => typeof s === "string" && s).slice(0, 12);
      st.updatedAt = Date.now();
    }
    saveCard(card);
    return true;
  } catch (e){
    console.warn("[summary] 合并更新失败", e);
    return false;
  }
}
