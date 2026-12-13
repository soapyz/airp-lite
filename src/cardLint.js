// cardLint.js - 角色卡体检（静态检查，不发请求、不改数据）
//
// 为什么需要它：角色卡里 90% 的「AI 变傻 / 认错人 / 说话不像」都不是模型问题，
// 而是卡片本身有结构缺陷 —— 字段空着、占位符写错、描述里全是「你」、
// 示例少了 <START>、开场白太长把上下文吃掉。这些肉眼很难发现，但机器一秒就能列出来。
//
// 设计原则：
//   1. 只报"会影响生成结果"的问题，不做文笔点评（那属于个人偏好）
//   2. 每条都说清"会怎么坏 + 怎么改"，不只是丢一个警告
//   3. 自动修复只碰绝对安全的（去空白、补 <START>），任何改语义的一律不自动做

import { estimateTokens } from "./utils.js";

/* 已知占位符：这些会被 promptBuilder 替换，出现是正常的 */
const KNOWN_PLACEHOLDERS = new Set([
  "user", "char", "char_description", "char_personality", "char_scenario",
  "mes_example", "char_post_history", "lore_injected",
]);

/* 关系词：出现这些词说明卡里有"角色 → 用户"的身份指向，最容易主客对调 */
const RELATION_WORDS = [
  "表姐", "表哥", "堂姐", "堂哥", "姐姐", "哥哥", "妹妹", "弟弟",
  "学姐", "学长", "上司", "下属", "主人", "仆人", "老师", "学生",
  "恋人", "女友", "男友", "妻子", "丈夫", "未婚妻", "未婚夫",
  "母亲", "父亲", "妈妈", "爸爸", "女儿", "儿子",
];

const TEXT_FIELDS = [
  ["description", "描述"],
  ["personality", "性格"],
  ["scenario", "场景"],
  ["first_mes", "开场白"],
  ["mes_example", "对话样例"],
  ["system_prompt", "卡片级 system_prompt"],
  ["post_history_instructions", "post_history"],
];

/** 数一段文字里某个字符/词出现了几次 */
function countOf(text, word){
  if (!text) return 0;
  let n = 0, i = 0;
  while ((i = text.indexOf(word, i)) !== -1){ n++; i += word.length; }
  return n;
}

/* 花括号写残的两种形态：{{user}  和  {user}} */
const KNOWN_KEYS = [...KNOWN_PLACEHOLDERS].join("|");
const BROKEN_L_RE = new RegExp(`\\{\\{\\s*(${KNOWN_KEYS})\\s*\\}(?!\\})`, "gi");
const BROKEN_R_RE = new RegExp(`(^|[^{])\\{\\s*(${KNOWN_KEYS})\\s*\\}\\}`, "gi");

/** @returns {string[]} ["描述 → {{user}", ...] */
function findBrokenPlaceholders(d){
  const out = [];
  for (const [key, label] of TEXT_FIELDS){
    const t = String(d[key] || "");
    if (!t || !t.includes("{")) continue;
    BROKEN_L_RE.lastIndex = 0;
    BROKEN_R_RE.lastIndex = 0;
    for (const m of t.matchAll(BROKEN_L_RE)) out.push(`${label} → ${m[0]}`);
    for (const m of t.matchAll(BROKEN_R_RE)) out.push(`${label} → ${m[0].trim()}`);
  }
  return out;
}

/**
 * 体检一张卡。
 * @param {object} card  { data, lorebook, name }
 * @param {object} [opts]
 * @param {string} [opts.userName] 当前生效的用户名（用于查身份冲突）
 * @returns {{score:number, issues:Array, stats:object}}
 */
export function lintCard(card, opts = {}){
  const d = (card && card.data) || card || {};
  const issues = [];
  // fixable=true 表示"一键修复"能安全处理（只动空白/标记，不改语义）
  const add = (level, title, detail, field, fixable = false) =>
    issues.push({ level, title, detail, field, fixable });

  const name = String(d.name || card?.name || "").trim();
  const desc = d.description || "";
  const first = d.first_mes || "";
  const example = d.mes_example || "";

  /* ---------- 1. 基础字段 ---------- */
  if (!name){
    add("error", "角色名是空的", "没有名字，AI 在对话里没法自称，消息区也会显示「AI」。", "name");
  } else {
    if (name.length > 24){
      add("warn", `角色名过长（${name.length} 字）`,
        "名字会被塞进每一层提示的「你扮演的是 X」，太长会稀释注意力。建议 2–8 字，长称号放昵称。", "name");
    }
    if (/\{\{|\}\}/.test(name)){
      add("error", "角色名里混进了占位符",
        "名字本身含 {{ }}，替换后会出现「你扮演的是 {{user}}」这种自指，模型会认错人。", "name");
    }
  }

  if (!desc.trim()){
    add("error", "描述（description）是空的",
      "这是角色唯一的信息来源。空的描述等于让模型自由发挥，人设会逐轮漂移。", "description");
  }
  if (!first.trim()){
    add("warn", "没有开场白（first_mes）",
      "新对话会是一片空白，AI 只能靠你先说话才知道从哪开始。", "first_mes");
  }
  if (!String(d.personality || "").trim()){
    add("info", "性格（personality）是空的",
      "不致命，但描述里通常只写身份背景，说话语气就没人管了。加 3–6 个关键词收益很大。", "personality");
  }

  /* ---------- 2. 占位符 ---------- */
  const badPh = new Set();
  for (const [key, label] of TEXT_FIELDS){
    const t = d[key] || "";
    const m = t.match(/\{\{\s*([\w\u4e00-\u9fa5]+)\s*\}\}/g) || [];
    for (const raw of m){
      const inner = raw.replace(/[{}\s]/g, "");
      // 大小写不算错：replacePlaceholders 现在会归一化（{{User}} 也认）
      if (!KNOWN_PLACEHOLDERS.has(inner.toLowerCase())) badPh.add(`${label} → ${raw}`);
    }
  }
  if (badPh.size){
    add("error", `有 ${badPh.size} 处占位符写错了名字`,
      `这些不会被替换，会原样念给模型：${[...badPh].slice(0, 6).join("、")}。` +
      `可用的只有 {{user}} {{char}} {{char_description}} {{char_personality}} {{char_scenario}} {{mes_example}} {{char_post_history}}。`);
  }

  // 花括号写残：{{user} 少一个右括号、{user}} 少一个左括号。
  // 这种最坑 —— 肉眼几乎看不出来，模型看到的是一行废字符。
  const brokenPh = findBrokenPlaceholders(d);
  if (brokenPh.length){
    add("error", `有 ${brokenPh.length} 处占位符括号不完整`,
      `例如 ${brokenPh.slice(0, 4).join("、")}。缺一个花括号就不会被替换，` +
      `开场白里会原样显示成 "{{user}" 这样的字。点「一键修复」可自动补齐。`,
      brokenPh[0].split(" → ")[0], true);
  }

  /* ---------- 3. 身份方向（最常见的"角色混乱"根因） ---------- */
  // 卡片把用户写进角色描述时，{{user}} 的取值会直接影响模型理解：
  // 空着或填"你"，就会得到「你（26岁）住院」这种"我扮演的是病人"的读法。
  const userPhN = countOf(desc, "{{user}}") + countOf(first, "{{user}}");
  if (userPhN >= 2 && !String(opts.userName || "").trim()){
    add("info", `描述/开场白里用了 ${userPhN} 次 {{user}}，但没设用户名`,
      "没设名字时 {{user}} 会被统一替换成「玩家」，句子读起来会有点别扭；" +
      "更关键的是，描述里一旦出现「{{user}}（26岁）住院」这种句子，" +
      "模型很容易认为「我扮演的就是这个 26 岁的人」。建议在 ⚙ → 用户角色里填真名。", "description");
  }
  const youCount = countOf(desc, "你") + countOf(d.personality || "", "你");
  const descLen = desc.length || 1;
  if (youCount >= 3 && youCount / (descLen / 60) >= 1.2){
    add("warn", `描述里出现 ${youCount} 次「你」`,
      "角色描述用第二人称写，模型会把「你」理解成『我要扮演的那个人』，于是把角色和用户对调" +
      "（典型症状：她管你叫表姐、你变成住院的那个）。建议描述改用第三人称或 {{char}}。", "description");
  }

  const rel = [...new Set(RELATION_WORDS.filter(w => desc.includes(w) || first.includes(w)))];
  if (rel.length && !String(opts.userName || "").trim()){
    add("info", `卡里有关系词（${rel.slice(0, 4).join("、")}），但没设用户名`,
      "提示里会把用户统一叫「玩家」，关系方向容易被模型弄反。在顶栏 ⚙ → 用户角色里填个名字，" +
      "或在描述里明确写「{{char}} 自称是 {{user}} 的表姐」这种带方向的句子。");
  }

  // 同一段里既用 {{char}} 又用「你」，是身份混乱的第二大来源：
  // 模型读到「{{char}} 看着你」，不容易判断「你」到底是角色还是对方。
  for (const [key, label] of [["description", "描述"], ["first_mes", "开场白"]]){
    const t = String(d[key] || "");
    if (!t) continue;
    const hasChar = /\{\{\s*char\s*\}\}/i.test(t);
    const youN = countOf(t, "你");
    if (hasChar && youN >= 2){
      add("warn", `${label}里混用了 {{char}} 和「你」（${youN} 次）`,
        "叙事人称不统一时，模型容易把「你」当成角色自己，于是开始替用户说话、或者把角色和用户对调。" +
        "建议全篇只用一种：要么通篇 {{char}} + {{user}}，要么通篇第三人称 + 「你」。", key);
    }
  }

  const userName = String(opts.userName || "").trim();
  if (userName && name && userName === name){
    add("error", "角色名和用户名一模一样",
      "两套提示都在说「你是 X」，模型无法区分谁是谁。", "name");
  }
  if (String(d.system_prompt || "").match(/你是\s*\{\{\s*user\s*\}\}|扮演\s*\{\{\s*user\s*\}\}/)){
    add("error", "卡片级 system_prompt 让 AI 扮演用户",
      "`你是 {{user}}` 会和预设里的「你扮演 {{char}}」直接打架。这里应该写 {{char}} 的规则。", "system_prompt");
  }

  /* ---------- 4. 对话样例格式 ---------- */
  if (example.trim()){
    if (!/<START>/i.test(example)){
      add("warn", "对话样例缺少 <START> 分隔符",
        "SillyTavern 的格式要求每段示例以 <START> 开头。没有它，模型有时会把示例当成正文续写" +
        "（表现为突然用旁白口吻复述人设）。点「一键修复」会自动补上。", "mes_example", true);
    }
    if (!/\{\{\s*char\s*\}\}|\{\{\s*user\s*\}\}/i.test(example)){
      add("warn", "对话样例里没有 {{char}} / {{user}} 标记",
        "模型看不出哪句是角色说的、哪句是用户说的，示例的作用会大打折扣。", "mes_example");
    }
  }

  /* ---------- 5. 长度与 token ---------- */
  const totalChars = TEXT_FIELDS.reduce((n, [k]) => n + String(d[k] || "").length, 0);
  const approxTokens = estimateTokens(
    TEXT_FIELDS.map(([k]) => d[k] || "").join("\n")
  );
  if (approxTokens > 2500){
    add("warn", `人设文本约 ${approxTokens} tokens`,
      "每轮都要重发一遍，上下文里留给剧情的空间就少了（32K 上下文下尤其明显）。" +
      "优先砍描述里的重复外貌描写，或把" + "支线设定挪进世界书按需触发。");
  }
  if (first.length > 1200){
    add("info", `开场白 ${first.length} 字，偏长`,
      "开场白会作为对话历史的第一条一直带着走。建议压到 600 字内，把细节留给正文。", "first_mes");
  } else if (first.trim() && first.length < 20){
    add("info", `开场白只有 ${first.length} 字`,
      "太短的开场白给不出场景和语气，模型第一轮容易写得很平。建议至少给一个动作 + 一句台词。", "first_mes");
  }

  /* ---------- 6. 世界书 ---------- */
  const entries = (card && card.lorebook && card.lorebook.entries) || [];
  const enabled = entries.filter(e => e.enabled !== false);
  if (entries.length){
    const noKeys = enabled.filter(e => !e.constant && !(e.keys || []).length);
    if (noKeys.length){
      add("warn", `${noKeys.length} 条世界书没有触发关键词`,
        `这些条目永远不会被注入：${noKeys.slice(0, 3).map(e => e.name || "(未命名)").join("、")}。` +
        "要么补关键词，要么勾「常驻」。");
    }
    const longOnes = enabled.filter(e => String(e.content || "").length > 1200);
    if (longOnes.length){
      add("info", `${longOnes.length} 条世界书内容超过 1200 字`,
        "命中的条目会整段注入，太长会把近期对话挤出去。建议一条只讲一件事。");
    }
    const dupKeys = new Map();
    for (const e of enabled){
      for (const k of (e.keys || [])){
        if (!k) continue;
        dupKeys.set(k, (dupKeys.get(k) || 0) + 1);
      }
    }
    const dups = [...dupKeys].filter(([, n]) => n > 1).map(([k]) => k);
    if (dups.length){
      add("info", `关键词重复：${dups.slice(0, 5).join("、")}`,
        "同一个词触发多条，容易一次灌进过量设定。确认是有意为之再留下。");
    }
  } else {
    add("info", "没有世界书条目",
      "不是问题。但当人设超过 1500 字时，把支线设定挪进世界书能让上下文轻很多。");
  }

  /* ---------- 7. 文本卫生 ---------- */
  for (const [key, label] of TEXT_FIELDS){
    const t = String(d[key] || "");
    if (!t) continue;
    if (/\r/.test(t)) add("info", `${label}里有回车符（\\r）`, "从 Windows 记事本粘过来常见，会导致换行错乱。一键修复可清。", key, true);
    if (t.includes("\u3000\u3000")) add("info", `${label}里有全角空格缩进`, "有些模型会把全角空格当成正文念出来，建议去掉。", key, true);
  }

  /* ---------- 打分 ---------- */
  const weight = { error: 12, warn: 5, info: 1 };
  const score = Math.max(0, 100 - issues.reduce((n, i) => n + weight[i.level], 0));

  const stats = {
    name, charCount: totalChars, approxTokens,
    loreEntries: entries.length,
    enabledLore: enabled.length,
    hasGreeting: !!first.trim(),
  };
  return { score, issues, stats };
}

/* ============== 自动修复（只做绝对不会改语义的事） ============== */

/**
 * @returns {{changed:string[], card:object}} 返回改了哪些字段（用于提示用户）
 */
export function autoFixCard(card){
  const d = card.data || card;
  const changed = [];

  const clean = (s) => String(s || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u3000\u3000/g, "")        // 全角缩进
    .replace(/[ \t]+$/gm, "")            // 行尾空白
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  for (const [key, label] of TEXT_FIELDS){
    const before = String(d[key] || "");
    if (!before) continue;
    let after = clean(before);
    // 占位符规范化：补残缺花括号、key 转小写（{{User}} → {{user}}）。
    // 只认已知 key，不动正文里其他花括号内容。
    if (after.includes("{")){
      const fixed = after
        .replace(BROKEN_R_RE, "$1{{$2}}")
        .replace(BROKEN_L_RE, "{{$1}}")
        .replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (whole, k) => {
          const low = k.toLowerCase();
          return KNOWN_PLACEHOLDERS.has(low) ? `{{${low}}}` : whole;
        });
      if (fixed !== after) after = fixed;
    }
    if (after !== before){
      d[key] = after;
      changed.push(label);
    }
  }

  // 对话样例缺 <START>：只在"已经有多轮样例"时补，避免给空样例塞标记
  const ex = String(d.mes_example || "");
  if (ex.trim() && !/<START>/i.test(ex) && (ex.match(/\{\{\s*(char|user)\s*\}\}/gi) || []).length >= 2){
    d.mes_example = "<START>\n" + ex;
    changed.push("对话样例补 <START>");
  }

  if (d.extensions && typeof d.extensions === "object"){
    // 空对象留着没意义，清掉省 token
    if (Object.keys(d.extensions).length === 0 && card.data) delete card.data.extensions;
  }
  return { changed, card };
}

/** 生成可复制的纯文本报告 */
export function formatReport(res, cardName = ""){
  const head = `角色卡体检 · ${cardName || res.stats.name || "(未命名)"}\n` +
    `得分 ${res.score}/100 · 人设约 ${res.stats.approxTokens} tokens · 世界书 ${res.stats.loreEntries} 条\n`;
  const icon = { error: "✕", warn: "!", info: "·" };
  const order = { error: 0, warn: 1, info: 2 };
  const lines = [...res.issues].sort((a, b) => order[a.level] - order[b.level])
    .map((i, n) => `${n + 1}. [${icon[i.level]}] ${i.title}\n   ${i.detail}`);
  return head + "\n" + (lines.join("\n") || "没有发现问题。");
}
