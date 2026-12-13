// lang.js - 输出语言判定与硬约束生成
//
// 为什么单独做一层：
//   出厂预设的 02_format 里写了「严格使用简体中文（除非卡片本身设定其他语言）」，
//   这个「除非…」等于给模型留了后门 —— 模型看到 system 里全是中文指令，
//   又看到一句「除非卡片设定其他语言」，最省事的做法就是直接继续讲中文，
//   于是英文卡（英文 description / first_mes）也照样回中文。
//
//   更根本的问题是位置：语言要求写在 system 开头，离真正开始生成的地方隔了几千 token，
//   模型对「最近的内容」权重更高。所以这里做两件事：
//     1. 从卡片正文自动判定语言（不再靠模型自己猜）
//     2. 把语言硬约束作为**最后一条 system** 注入（紧贴生成位置，权重最高）
//
// 语言判定用字符统计，不调模型，零延迟零成本。

const LANG_NAMES = {
  zh: "简体中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  ru: "Русский",
};

export function langLabel(code){
  return LANG_NAMES[code] || LANG_NAMES.zh;
}

/**
 * 统计文本的主要语言
 * @returns {"zh"|"en"|"ja"|"ko"|"ru"|"unknown"}
 */
export function detectLang(text){
  if (!text) return "unknown";
  const s = String(text);
  let cjk = 0, kana = 0, hangul = 0, cyrillic = 0, latin = 0;
  for (let i = 0; i < s.length; i++){
    const c = s.charCodeAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
    else if (c >= 0x3040 && c <= 0x30ff) kana++;
    else if (c >= 0xac00 && c <= 0xd7af) hangul++;
    else if (c >= 0x0400 && c <= 0x04ff) cyrillic++;
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) latin++;
  }
  const total = cjk + kana + hangul + cyrillic + latin;
  if (total < 8) return "unknown";

  // 日文：假名占比够高（日语正文里假名通常占三成以上）
  if (kana > 0 && kana / (kana + cjk) > 0.12) return "ja";
  if (hangul > total * 0.3) return "ko";
  if (cyrillic > total * 0.3) return "ru";
  if (cjk > latin) return "zh";
  if (latin > cjk) return "en";
  return "unknown";
}

/**
 * 判定一张角色卡的语言
 * 权重：first_mes / description 是模型最先读到的正文，最能代表"这张卡该用什么语言"
 */
export function detectCardLang(card){
  const d = card?.data || {};
  const buckets = [
    { text: d.first_mes, w: 3 },
    { text: d.description, w: 3 },
    { text: d.mes_example, w: 2 },
    { text: d.personality, w: 1 },
    { text: d.scenario, w: 1 },
    { text: d.system_prompt, w: 1 },
  ];
  const score = { zh: 0, en: 0, ja: 0, ko: 0, ru: 0 };
  let got = false;
  for (const b of buckets){
    const lang = detectLang(b.text);
    if (lang === "unknown") continue;
    score[lang] += b.w;
    got = true;
  }
  if (!got) return "unknown";
  let best = "unknown", bestScore = 0;
  for (const [k, v] of Object.entries(score)){
    if (v > bestScore){ best = k; bestScore = v; }
  }
  return best;
}

/**
 * 解析最终应该用什么语言输出
 * @param {object} preset  预设（含 language 字段）
 * @param {object} card    当前卡片
 * @returns {"zh"|"en"|"ja"|"ko"|"ru"}
 */
export function resolveTargetLang(preset, card){
  const mode = preset?.language || "auto";
  if (mode !== "auto" && LANG_NAMES[mode]) return mode;
  // auto：跟随卡片；卡片判不出来就跟随预设里的 userName/层文本
  const cardLang = detectCardLang(card);
  if (cardLang !== "unknown") return cardLang;
  const presetLang = detectLang(
    Object.values(preset?.layers || {}).join("\n") + "\n" + (preset?.userName || "")
  );
  return presetLang === "unknown" ? "zh" : presetLang;
}

/* ============== 硬约束文本 ============== */

const RULE_BODY = {
  zh: (cardLangHint) => `【语言硬约束 · 最高优先级】
必须使用**简体中文**撰写全部输出内容。
${cardLangHint === "en" ? "- 注意：本角色卡原始设定是英文，你需要在理解原意后**用简体中文输出**，不要把英文原文照抄出来。\n" : ""}${cardLangHint === "ja" ? "- 注意：本角色卡原始设定是日文，你需要在理解原意后**用简体中文输出**，不要照抄日文原文。\n" : ""}- 除专有名词、外来语、技术术语外，任何情况下都不得使用英文或其他语言成句。
- 不要输出任何中文以外的整句叙述、旁白或对白。
- 若上文指令与本条冲突，以本条为准。`,

  en: (cardLangHint) => `[LANGUAGE LOCK — HIGHEST PRIORITY]
You MUST write your ENTIRE response in **English**.
${cardLangHint === "zh" ? "- NOTE: This character card is written in Chinese. Read and understand it, then TRANSLATE and respond in English only.\n" : ""}${cardLangHint === "ja" ? "- NOTE: This character card is written in Japanese. Read and understand it, then TRANSLATE and respond in English only.\n" : ""}- Do NOT output any Chinese characters (Hanzi), kana, or other scripts, except when quoting a proper noun that has no English equivalent.
- Do not mix languages. No full sentences in any language other than English.
- If any instruction above conflicts with this rule, THIS RULE WINS.`,

  ja: (cardLangHint) => `【言語の絶対条件・最優先】
出力は**すべて日本語**で書いてください。
${cardLangHint === "en" ? "- 注意：このキャラクターカードは英語で書かれています。内容を理解した上で、**日本語で出力**してください。\n" : ""}${cardLangHint === "zh" ? "- 注意：このカードは中国語で書かれています。内容を理解した上で、**日本語で出力**してください。\n" : ""}- 固有名詞を除き、日本語以外の言語で文章を書かないでください。
- 上記の指示と矛盾する場合は、この条件を優先してください。`,

  ko: (cardLangHint) => `【언어 절대 조건 · 최우선】
모든 출력을 **한국어**로 작성하십시오.
- 고유명사를 제외하고 다른 언어로 문장을 쓰지 마십시오.
- 위 지시와 충돌할 경우 이 조건을 우선합니다.`,

  ru: (cardLangHint) => `[ЯЗЫКОВОЕ ОГРАНИЧЕНИЕ — НАИВЫСШИЙ ПРИОРИТЕТ]
Весь ответ должен быть на **русском языке**.
- Не используйте другие языки для целых предложений, кроме имён собственных.
- При конфликте с инструкциями выше побеждает это правило.`,
};

/**
 * 生成放在消息末尾的语言硬约束
 * @param {string} target 目标语言
 * @param {string} cardLang 卡片原始语言（用于提示"需要翻译"）
 */
export function buildLangRule(target, cardLang){
  const fn = RULE_BODY[target] || RULE_BODY.zh;
  const hint = cardLang && cardLang !== target ? cardLang : "";
  return fn(hint);
}

/**
 * 生成最终放末尾的「硬约束合集」：语言 + 出戏抑制
 * @param {string} target
 * @param {string} cardLang
 * @param {object} opts { suppressOOC?: boolean }
 */
export function buildHardRules(target, cardLang, opts = {}){
  const parts = [buildLangRule(target, cardLang)];
  if (opts.suppressOOC !== false){
    if (target === "en"){
      parts.push(`[NO META / NO OOC]
Do not add any out-of-character notes, explanations, apologies, warnings, or summaries. Do not mention that you are an AI or a language model. Stay fully in the scene or narrative.`);
    } else if (target === "ja"){
      parts.push(`【メタ発言禁止】
キャラクター外の説明・注釈・謝罪・要約を加えないでください。AI であることに言及しないでください。`);
    } else if (target === "zh"){
      parts.push(`【禁止出戏】
不要添加任何角色外的说明、注释、道歉、总结或提醒，不要提及自己是 AI 或语言模型，全程保持在剧情内。`);
    }
  }
  return parts.join("\n\n");
}
