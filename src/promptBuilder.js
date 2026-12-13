// promptBuilder.js - Prompt 组装管线
// 参考 SillyTavern 的顺序：
//   [大 system] + history（summarize + 尾部 N 条，可插入作者注释） + user 当前输入 + [独立 system post_history]
import { replacePlaceholders, estimateTokens } from "./utils.js";
import { getActivePreset } from "./presetManager.js";
import { getEffectiveUserPersona } from "./store.js";
import { resolveTargetLang, detectCardLang, buildHardRules } from "./lang.js";
import * as loreEngine from "./loreEngine.js";

/**
 * 构建最终 messages 数组
 */
export function buildMessages(opts){
  const { card, userInput, scanText } = opts;
  // 图片消息（_image）是纯展示用的，正文为空。放进 messages 会变成
  // {role:"assistant", content:""}：严格模板直接 400，宽松模板会当成"AI 沉默了一轮"。
  // 所以在这里一次性滤掉，别指望下游的 normalizeMessages —— 它为了保住
  // "被中断的半截回复"，会故意保留空 content 的 assistant。
  // 失败占位（_failed）同理：它只是 UI 上的「这一条崩了，可重试」，绝不能进 prompt。
  const history = (opts.history || []).filter(m => m && !m._image && !m._failed);
  const preset = getActivePreset();
  if (!card || !card.data){
    return { messages: [], loreHits: [], totalTokens: 0 };
  }
  const d = card.data;
  // 用户身份：卡片级覆盖 > 全局 > 预设默认
  const persona = getEffectiveUserPersona(card.id);
  const charName = d.name || "角色";
  // {{user}} 必须是**一个明确的名字/称谓**，不能是「你」。
  //
  // 原因：整套提示里「你」永远是「你要扮演的那个角色」（"你扮演的角色是 {{char}}"）。
  // 一旦 {{user}} 也被替换成「你」，卡片里那句「[设定: {{user}}（26岁）车祸住院]」
  // 就变成「你（26岁）车祸住院」——紧跟在「你扮演的角色是 杏奈」后面，
  // 模型只能理解成「杏奈是那个住院的 26 岁病人」，于是病人/表姐的关系整个反过来。
  // 这是「她自己明明是表姐，却管玩家叫表姐」的直接原因。
  const userName = normalizeUserName(persona.name?.trim() || preset.userName);

  // 1. 世界书扫描
  const lore = loreEngine.scan(scanText || "", card.lorebook);

  // 2. 占位符替换 map
  const phMap = {
    user: userName,
    char: charName,
    char_description: d.description,
    char_personality: d.personality,
    char_scenario: d.scenario,
    mes_example: d.mes_example,
    char_post_history: d.post_history_instructions,
    lore_injected: lore.injectedText,
  };

  // 3. 拼装大 system（按预设 layerOrder）
  const order = preset.layerOrder || [];
  const sysParts = [];
  const introIdx = order.indexOf("03_char_intro");
  let personaAt = -1;   // 用户身份段落要插在身份锚定之后
  for (let i = 0; i < order.length; i++){
    const key = order[i];
    if (preset.layerEnabled[key] === false) continue;
    const tpl = preset.layers[key];
    if (!tpl) continue;
    let text = replacePlaceholders(tpl, phMap);
    if (key === "03_char_intro" && d.system_prompt){
      text += "\n\n【卡片级 system_prompt（优先级最高）】\n" +
        replacePlaceholders(d.system_prompt, phMap);
    }
    text = cleanDanglingHeaders(text);
    // 字段本身是空的就别留个光秃秃的标题
    // （「【当前场景】」下面什么都没有，只会让模型以为场景被刻意省略）
    if (isOnlyHeaders(text)) continue;
    sysParts.push(text.trim());

    // 3.2 身份锚定：紧跟在角色介绍之后。
    //     它要解决的是「谁是谁」和「关系方向」，必须离角色描述最近，
    //     因为角色描述里最容易出现「{{user}} xxx」这类会把主语搞混的句子。
    if (i === introIdx){
      sysParts.push(buildIdentityAnchor(charName, userName));
      personaAt = sysParts.length;
    }
  }
  // 角色介绍那一层被关掉了也要有锚定，否则整套 prompt 没有"谁是谁"的定义
  if (personaAt < 0){
    sysParts.unshift(buildIdentityAnchor(charName, userName));
    personaAt = 1;
  }

  // 3.5 用户 persona 注入（紧跟在身份锚定之后，让 AI 知道用户是谁）
  if (persona.description?.trim()){
    const personaText = `【用户身份：${userName}】\n${persona.description.trim()}\n\n请在叙事中保持对用户身份的一致认知（外貌、身份、能力、关系）。`;
    sysParts.splice(personaAt, 0, personaText);
  }

  // 4. 故事状态注入（梨园·每拍锚定）
  try {
    // 避免循环依赖：动态 require 在 ES Module 不行，直接读卡片扩展
    const st = d.extensions?.storyState;
    if (st?.enabled){
      const parts = [];
      if (st.time) parts.push(`时间：${st.time}`);
      if (st.place) parts.push(`地点：${st.place}`);
      if (Array.isArray(st.items) && st.items.length) parts.push(`随身物品：${st.items.join("、")}`);
      if (Array.isArray(st.npcs) && st.npcs.length) parts.push(`在场人物：${st.npcs.join("、")}`);
      if (st.summary) parts.push(`剧情回顾：${st.summary}`);
      if (parts.length){
        sysParts.push("【剧情状态档案】（每拍锚定，请保持设定一致，剧情推进后这些状态会同步更新）\n" + parts.join("\n"));
      }
    }
  } catch (e){ console.warn("[promptBuilder] 故事状态注入失败", e); }

  const bigSystem = sysParts.join("\n\n");

  // 5. history：summarize + 尾部保留
  //    历史里存的是**原文**（开场白里的 {{user}} 没被替换过），
  //    直接发给模型它就真会看到 "{{user}}" 五个字符，于是自己瞎猜谁是谁。
  //    所以在送进 messages 之前统一替换一次（存储层不动，换 persona 后仍能跟着变）。
  const histVars = { user: userName, char: charName };
  // 白名单挑字段，而不是把内部消息对象原样发出去。
  // 以前用 {...m} 展开，会把 ts / _lore / _meta / swipes 一起塞进请求体：
  // 宽容的服务端当没看见，严格校验的网关直接 400，而且每条消息白传几百字节。
  const normHist = history.map(m => {
    if (!m || typeof m !== "object") return m;
    const content = (typeof m.content === "string" && m.content.includes("{{"))
      ? replacePlaceholders(m.content, histVars)
      : m.content;
    const out = { role: m.role, content };
    // 联网：上一轮的 server_tool_calls 必须原样回传（含 kind / signature）。
    // DeepSeek 靠 signature 还原"读过哪些网页"，丢掉它这部分上下文就断了。
    const calls = m._meta?.stats?.serverToolCalls;
    if (m.role === "assistant" && calls && calls.length) out.server_tool_calls = calls;
    return out;
  });

  const tail = preset.historyTail || 20;
  const historyMsgs = [];
  if (normHist.length > tail){
    const head = normHist.slice(0, normHist.length - tail);
    const summary = summarizeHistory(head, userName, charName, card);
    if (summary) historyMsgs.push({ role: "system", content: summary });
    historyMsgs.push(...normHist.slice(normHist.length - tail));
  } else {
    historyMsgs.push(...normHist);
  }

  // 6. 作者注释（SillyTavern A）：注入到 history 倒数第 depth 条之后
  const authorNote = d.extensions?.authorNote;
  if (authorNote?.enabled && authorNote.text?.trim()){
    const depth = Math.max(1, Math.min(authorNote.depth || 4, historyMsgs.length));
    const insertAt = historyMsgs.length - depth;
    historyMsgs.splice(insertAt, 0, {
      role: "system",
      content: "[Author's Note]\n" + authorNote.text.trim(),
    });
  }

  // 7. 当前用户输入（同样要过一遍占位符：点选项填入的文本里常带 {{char}}）
  const finalUser = userInput != null
    ? [{ role: "user", content: replacePlaceholders(String(userInput), histVars) }]
    : [];

  // 8. post_history_instructions 作为独立 system 放最后
  const postHistory = d.post_history_instructions
    ? [{ role: "system", content: replacePlaceholders(d.post_history_instructions, phMap) }]
    : [];

  // 8.5 语言 / 出戏硬约束 —— 必须放在整串消息的**最末尾**。
  //     原因见 lang.js 顶部注释：写在 system 开头时，距离生成位置隔了几千 token，
  //     模型对它的注意力会被前面的角色卡内容冲淡，英文卡照样回中文。
  //     放到最后一条 system，紧贴生成位置，权重最高，实测对语言漂移最有效。
  const targetLang = resolveTargetLang(preset, card);
  const cardLang = detectCardLang(card);
  const hardRule = buildHardRules(targetLang, cardLang, {
    suppressOOC: preset.suppressOOC !== false,
  });
  const hardRules = hardRule ? [{ role: "system", content: hardRule }] : [];

  // 8.6 身份尾注：整串消息最后再钉一次。
  //     长上下文里，开头那句「你是谁」隔了几千 token，权重会被冲淡；
  //     紧贴生成位置的这一句几乎不会跑偏，成本约 40 token。
  const identityTail = {
    role: "system",
    content:
      `【最后确认】你写的是 ${charName} 的台词与行动。${userName} 是另一个人，` +
      `他/她的言行不在你的控制范围内，不要代写。不要用 ${charName} 自己的身份词去称呼 ${userName}。`,
  };

  // 9. 组装最终 messages
  const messages = [
    { role: "system", content: bigSystem },
    ...historyMsgs,
    ...finalUser,
    ...postHistory,
    identityTail,
    ...hardRules,
  ];

  const totalTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);

  return {
    messages,
    loreHits: lore.entries.map(e => e.id),
    loreTokens: lore.totalTokens,
    totalTokens,
    targetLang,
    cardLang,
  };
}

/**
 * 历史摘要。
 * 优先用**已经生成好的真摘要**（由 summaryEngine 调 LLM 产出，存在卡片扩展里）；
 * 没有时才降级为纯文本拼接。
 *
 * 为什么要区分：
 *   旧版每轮都把前 N 条各截 200 字拼进去，超长对话时这部分能膨胀到几千 token，
 *   而且信息密度极低（全是零碎片段）。真摘要只有一两百字却能保住关键剧情。
 */
function summarizeHistory(headMsgs, userName, charName, card){
  if (!headMsgs || headMsgs.length === 0) return null;

  // 1. 优先用真摘要
  const cached = card?.data?.extensions?.historySummary;
  if (cached?.text && cached.coveredCount > 0){
    const covered = Math.min(cached.coveredCount, headMsgs.length);
    // 摘要覆盖的条数之后、headMsgs 末尾之间可能还有没被摘要覆盖的，补上原文
    const rest = headMsgs.slice(covered);
    const lines = ["【前情提要】（AI 摘要）", cached.text];
    if (rest.length){
      lines.push("【紧随其后的片段】");
      for (const m of rest){
        const speaker = m.role === "user" ? userName : (m.role === "assistant" ? charName : "旁白");
        lines.push(`【${speaker}】${(m.content || "").slice(0, 160)}`);
      }
    }
    return lines.join("\n");
  }

  // 2. 降级：纯文本拼接（并把单条截断调小，控制体积）
  const parts = [];
  for (const m of headMsgs){
    const speaker = m.role === "user" ? userName : (m.role === "assistant" ? charName : "旁白");
    const content = (m.content || "").slice(0, 120);
    parts.push(`【${speaker}】${content}`);
  }
  return "【前情提要】\n以下是此前对话的要点回顾：\n" + parts.join("\n");
}

/* ============== 身份相关的小工具 ============== */

// 这些都不是"名字"，只是代词。留着它们会让整套提示里的「你」指代重叠。
const PRONOUN_NAMES = new Set(["你", "您", "我", "他", "她", "它", "他们", "她们", "用户", "本人", "自己"]);

/**
 * 把 {{user}} 归一化成一个明确的称谓。
 * 空值、纯代词、英文 user/you 一律换成「玩家」——
 * 提示里统一用它，正文里模型自然会写「你」或人名，不会真的喊「玩家」。
 */
export function normalizeUserName(raw){
  const s = String(raw || "").trim();
  if (!s) return "玩家";
  if (PRONOUN_NAMES.has(s)) return "玩家";
  if (/^(user|you|me|player)$/i.test(s)) return "玩家";
  return s;
}

/**
 * 删掉"只有标题、没有正文"的小节头。
 * 例如卡片 personality / scenario 是空的，模板却还留着一个
 * 「【性格特质】」孤零零挂在最后，模型会以为这是刻意省略了什么。
 */
function cleanDanglingHeaders(text){
  if (!text) return "";
  return String(text)
    // 标题后面（可以隔空行）紧跟另一个标题、或直接到头 —— 这个标题下面没内容
    .replace(/【[^】\n]{1,30}】[ \t]*(?=(?:\n[ \t]*)*(?:【|$))/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 整段只有标题没有内容？那就整层跳过 */
function isOnlyHeaders(text){
  const bare = String(text || "").replace(/【[^】]*】/g, "").replace(/[\s:：\-—]/g, "");
  return bare.length === 0;
}

/**
 * 身份锚定段。
 *
 * 这是"角色互换"这一类问题最有效的补丁：把「你是谁」「{{user}} 是谁」
 * 「关系朝哪个方向」三件事用祈使句钉死，而不是依赖模型从角色描述里自己推断。
 */
function buildIdentityAnchor(charName, userName){
  return [
    "【身份锚定 · 最高优先级，与任何后续描述冲突时以此为准】",
    `- 你扮演的是「${charName}」。所有台词、动作、神态、心理描写，都只属于 ${charName}。`,
    `- 「${userName}」是另一个人，是你对话的对方。提示里凡是出现「${userName}」，一律理解为「对面那个人」，绝不是你自己。`,
    `- 不要代替 ${userName} 说话、行动、思考，不要替 ${userName} 写内心独白，也不要替他/她决定情绪反应。`,
    `- 关系方向要摆正：如果设定里写着「${charName} 自称是 ${userName} 的表姐 / 亲戚 / 上司 / 恋人」之类，`,
    `  那是 ${charName} 对外的身份或自居，方向是「${charName} → ${userName}」。不要反过来用这个身份去称呼 ${userName}。`,
    `- 称呼 ${userName} 时用「你」「您」或设定里属于对方的称谓；不要用只属于 ${charName} 的身份词。`,
  ].join("\n");
}
