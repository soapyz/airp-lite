// agentActions.js - AI 助手「动作协议」（方案 A：JSON 动作，不依赖模型 function calling）
//
// 设计原则（安全优先）：
//   1. 只暴露白名单动作，模型编不出新动作；
//   2. 所有**写入**动作必须由用户在界面上点「确认执行」才落地，模型自己不能直接改；
//   3. API Key / 模型端点 / 清空数据 这类高危对象**硬禁**，既没有对应动作，也在参数里做正则拦截；
//   4. 每个动作都要给出「人话摘要」，让用户在确认前看清到底要改什么。
import {
  state, loadCard, saveCard, getPreset, upsertPreset, savePresets,
  saveChatHistory, getEffectiveUserPersona,
} from "./store.js";
import { getActivePreset, listPresets } from "./presetManager.js";
import { buildMessages } from "./promptBuilder.js";
import { estimateTokens, genId } from "./utils.js";

/* ============== 硬禁：任何参数里出现这些，直接拒绝 ============== */
const FORBIDDEN_PATTERNS = [
  /api[_-]?key/i, /\bapiKey\b/, /\bsecret\b/i, /\btoken\b/i,
  /authorization/i, /bearer\s+/i,
  /clearAllData/i, /localStorage\.clear/i,
];

function assertSafe(args){
  const flat = JSON.stringify(args || {});
  for (const re of FORBIDDEN_PATTERNS){
    if (re.test(flat)){
      throw new Error("参数里出现了 API Key / 密钥 / 清空数据 之类的内容，已拒绝执行。这类信息不允许由 AI 助手读写。");
    }
  }
}

/* ============== 小工具 ============== */
function needCard(name){
  const id = state.session.cardId;
  if (!id) throw new Error("当前没有选中的卡片");
  const card = loadCard(id);
  if (!card) throw new Error("卡片加载失败");
  if (name && name !== card.data?.name && name !== card.name){
    // 允许写成「当前卡」或省略；只有明确要求别的卡时才提示
    if (!/当前|this/i.test(name)){
      throw new Error(`为了安全，动作只能作用于**当前卡片**（现在是「${card.data?.name}」）。要改别的卡，请先在左栏选中它。`);
    }
  }
  return card;
}

function clip(s, n = 1200){
  const t = String(s || "");
  return t.length > n ? t.slice(0, n) + `\n…（已截断，共 ${t.length} 字）` : t;
}

function fmtCard(card){
  const d = card.data || {};
  return {
    名字: d.name || card.name,
    标签: d.tags || [],
    文件夹: card.folder || "",
    描述: clip(d.description, 700),
    性格: clip(d.personality, 400),
    场景: clip(d.scenario, 400),
    开场白: clip(d.first_mes, 400),
    示例对话: clip(d.mes_example, 500),
    卡片级system: clip(d.system_prompt, 500),
    世界书条目数: card.lorebook?.entries?.length || 0,
  };
}

/* ============== 动作注册表 ============== */
export const ACTIONS = {
  /* ---------- 只读 ---------- */
  list_cards: {
    label: "列出所有角色卡",
    write: false,
    args: {},
    describe: () => "列出左栏全部角色卡（名字 / 标签 / 最近使用）",
    run(){
      return state.cardsIndex.map(c => ({
        id: c.id, 名字: c.name, 标签: c.tags || [], 文件夹: c.folder || "",
        当前选中: c.id === state.session.cardId,
      }));
    },
  },

  get_card: {
    label: "查看角色卡内容",
    write: false,
    args: {},
    describe: () => "读取当前卡片的所有字段",
    run(){ return fmtCard(needCard()); },
  },

  get_worldbook: {
    label: "查看世界书",
    write: false,
    args: {},
    describe: () => "读取当前卡的世界书条目（关键词 / 是否常驻 / 是否正则 / 内容）",
    run(){
      const card = needCard();
      const lb = card.lorebook || {};
      return {
        扫描深度: lb.scanDepth, token预算: lb.tokenBudget, 递归扫描: !!lb.recursiveScanning,
        条目: (lb.entries || []).map(e => ({
          名字: e.name, 关键词: e.keys, 常驻: !!e.constant,
          正则: !!e.useRegex, 启用: e.enabled !== false, 内容: clip(e.content, 400),
        })),
      };
    },
  },

  get_preset: {
    label: "查看预设",
    write: false,
    args: {},
    describe: () => "读取当前预设的全部参数和每一层 prompt 原文",
    run(){
      const p = getActivePreset();
      return {
        名字: p.name, 温度: p.temperature, maxTokens: p.maxTokens,
        历史保留条数: p.historyTail, 输出语言: p.language || "auto",
        禁止出戏: p.suppressOOC !== false,
        层: Object.fromEntries((p.layerOrder || []).map(k => [k, {
          启用: p.layerEnabled?.[k] !== false,
          文本: clip(p.layers?.[k], 1500),
        }])),
      };
    },
  },

  list_presets: {
    label: "列出预设",
    write: false,
    args: {},
    describe: () => "列出全部预设及当前启用的是哪个",
    run(){
      return listPresets().map(p => ({
        id: p.id, 名字: p.name, 温度: p.temperature,
        当前启用: p.id === state.ui.activePresetId,
      }));
    },
  },

  get_prompt: {
    label: "查看当前完整 prompt",
    write: false,
    args: {},
    describe: () => "把现在真正发给模型的 messages 全部摊开（含 system、世界书注入、末尾语言约束）+ token 估算",
    run(){
      const card = needCard();
      const scanText = state.session.history.slice(-(card.lorebook?.scanDepth || 16))
        .map(m => m.content).join("\n");
      const built = buildMessages({
        card, history: state.session.history, userInput: null, scanText,
      });
      return {
        输出语言: built.targetLang,
        卡片判定语言: built.cardLang,
        总token: built.totalTokens,
        messages: built.messages.map((m, i) => ({
          "#": i + 1, role: m.role, tokens: estimateTokens(m.content), 内容: clip(m.content, 1600),
        })),
      };
    },
  },

  get_history: {
    label: "查看最近对话",
    write: false,
    args: { count: "取最近几条（默认 12，最多 40）" },
    describe: (a) => `读取最近 ${a?.count || 12} 条主对话`,
    run(args = {}){
      const n = Math.max(1, Math.min(parseInt(args.count) || 12, 40));
      const card = needCard();
      const who = { user: "用户", assistant: card.data?.name || "角色", system: "系统" };
      return state.session.history.slice(-n).map((m, i) => ({
        "#": i + 1, 角色: who[m.role] || m.role, 内容: clip(m.content, 600),
      }));
    },
  },

  get_status: {
    label: "查看当前状态",
    write: false,
    args: {},
    describe: () => "当前卡片 / 预设 / 输出语言 / 模型 / 摘要覆盖情况",
    run(){
      const card = needCard();
      const p = getActivePreset();
      const sum = card.data?.extensions?.historySummary;
      return {
        当前卡片: card.data?.name,
        当前预设: p.name,
        模型: state.apiCfg?.model || "(未配置)",
        对话条数: state.session.history.length,
        AI摘要: sum?.text ? `已覆盖前 ${sum.coveredCount} 条，${sum.text.length} 字` : "还没有",
        故事状态: card.data?.extensions?.storyState?.enabled ? "已启用" : "未启用",
        作者注释: card.data?.extensions?.authorNote?.enabled ? "已启用" : "未启用",
      };
    },
  },

  /* ---------- 写入（需用户确认） ---------- */
  set_preset_layer: {
    label: "改预设某一层",
    write: true,
    args: { layer: "层 key，如 02_format", text: "新的完整文本" },
    describe: (a) => `把预设「${getActivePreset().name}」的 ${a?.layer} 层替换成 ${String(a?.text || "").length} 字的新内容`,
    run(args = {}){
      const p = getActivePreset();
      const key = String(args.layer || "").trim();
      if (!p.layers?.[key]) throw new Error(`预设里没有这一层：${key}。可用的层：${Object.keys(p.layers).join(", ")}`);
      const text = String(args.text ?? "");
      if (!text.trim()) throw new Error("新内容为空，已拒绝（清空一层会让角色设定失效）");
      p.layers[key] = text;
      p.schemaVersion = Math.max(p.schemaVersion || 0, 99); // 标记为用户改过，阻止出厂同步覆盖
      upsertPreset(p);
      savePresets();
      return { 结果: `已更新 ${key} 层`, 新长度: text.length };
    },
  },

  set_preset_param: {
    label: "改预设参数",
    write: true,
    args: { temperature: "0~2", maxTokens: "100~8000", historyTail: "4~60" },
    describe: (a) => `调整温度/长度/历史条数：${Object.entries(a || {}).map(([k, v]) => `${k}=${v}`).join("，")}`,
    run(args = {}){
      const p = getActivePreset();
      const out = {};
      if (args.temperature != null){
        const t = parseFloat(args.temperature);
        if (!(t >= 0 && t <= 2)) throw new Error("温度必须在 0~2 之间");
        p.temperature = t; out.温度 = t;
      }
      if (args.maxTokens != null){
        const n = parseInt(args.maxTokens);
        if (!(n >= 100 && n <= 8000)) throw new Error("maxTokens 必须在 100~8000 之间");
        p.maxTokens = n; out.maxTokens = n;
      }
      if (args.historyTail != null){
        const n = parseInt(args.historyTail);
        if (!(n >= 4 && n <= 60)) throw new Error("historyTail 必须在 4~60 之间");
        p.historyTail = n; out.历史条数 = n;
      }
      if (!Object.keys(out).length) throw new Error("没有给出任何要改的参数");
      p.schemaVersion = Math.max(p.schemaVersion || 0, 99);
      upsertPreset(p);
      savePresets();
      return out;
    },
  },

  set_output_language: {
    label: "设定输出语言",
    write: true,
    args: { language: "auto / zh / en / ja / ko / ru / off" },
    describe: (a) => `把当前预设的输出语言设为 ${a?.language}（auto = 跟随角色卡语言）`,
    run(args = {}){
      const lang = String(args.language || "").trim();
      const ok = ["auto", "zh", "en", "ja", "ko", "ru", "off"];
      if (!ok.includes(lang)) throw new Error(`语言只能是：${ok.join(" / ")}`);
      const p = getActivePreset();
      p.language = lang;
      p.schemaVersion = Math.max(p.schemaVersion || 0, 99);
      upsertPreset(p);
      savePresets();
      return { 结果: `输出语言已设为 ${lang}`, 提示: lang === "off" ? "已关闭语言锁定" : "" };
    },
  },

  update_card: {
    label: "改角色卡字段",
    write: true,
    args: { field: "description/personality/scenario/first_mes/mes_example/system_prompt/post_history_instructions", value: "新内容" },
    describe: (a) => `改当前卡的 ${a?.field}，新内容 ${String(a?.value || "").length} 字`,
    run(args = {}){
      const field = String(args.field || "").trim();
      const allowed = ["description", "personality", "scenario", "first_mes", "mes_example", "system_prompt", "post_history_instructions"];
      if (!allowed.includes(field)) throw new Error(`不允许改这个字段。可用：${allowed.join(", ")}`);
      const card = needCard();
      const value = String(args.value ?? "");
      card.data[field] = value;
      card.updatedAt = Date.now();
      saveCard(card);
      return { 结果: `已更新 ${field}`, 新长度: value.length };
    },
  },

  add_lore_entry: {
    label: "加世界书条目",
    write: true,
    args: { name: "条目名", keys: ["触发词"], content: "注入内容", constant: false, useRegex: false },
    describe: (a) => `新增世界书条目「${a?.name}」，触发词：${(a?.keys || []).join("、") || "（常驻）"}`,
    run(args = {}){
      const card = needCard();
      card.lorebook = card.lorebook || { entries: [] };
      card.lorebook.entries = card.lorebook.entries || [];
      const keys = Array.isArray(args.keys) ? args.keys.map(String) : String(args.keys || "").split(/[,，]/).filter(Boolean);
      const content = String(args.content || "").trim();
      if (!content) throw new Error("条目内容不能为空");
      if (!keys.length && !args.constant) throw new Error("要么给触发词，要么设为常驻，否则这条永远触发不了");
      const entry = {
        id: genId("e"),
        name: String(args.name || "新条目"),
        keys,
        content,
        enabled: true,
        constant: !!args.constant,
        useRegex: !!args.useRegex,
        insertionOrder: card.lorebook.entries.length,
        extensions: {},
      };
      card.lorebook.entries.push(entry);
      card.updatedAt = Date.now();
      saveCard(card);
      return { 结果: "已新增条目", 条目: entry.name, 触发词: keys, 当前条目数: card.lorebook.entries.length };
    },
  },

  update_lore_entry: {
    label: "改世界书条目",
    write: true,
    args: { name: "条目名（按名字定位）", content: "新内容（可省略）", keys: ["新触发词"] },
    describe: (a) => `修改世界书条目「${a?.name}」${a?.content ? "的内容" : ""}${a?.keys ? "和触发词" : ""}`,
    run(args = {}){
      const card = needCard();
      const target = String(args.name || "").trim();
      const entries = card.lorebook?.entries || [];
      const e = entries.find(x => x.name === target);
      if (!e) throw new Error(`找不到条目「${target}」。现有：${entries.map(x => x.name).join("、") || "（空）"}`);
      if (args.content != null){
        const c = String(args.content).trim();
        if (!c) throw new Error("内容不能清空");
        e.content = c;
      }
      if (args.keys != null){
        e.keys = Array.isArray(args.keys) ? args.keys.map(String) : String(args.keys).split(/[,，]/).filter(Boolean);
      }
      if (args.constant != null) e.constant = !!args.constant;
      card.updatedAt = Date.now();
      saveCard(card);
      return { 结果: `已更新条目「${e.name}」`, 触发词: e.keys, 长度: e.content.length };
    },
  },

  set_author_note: {
    label: "设置作者注释（剧情干预）",
    write: true,
    args: { text: "要注入的指令，如：让主角尽快发现密道", depth: "插入到倒数第几条之后（默认 4）", enabled: "是否启用" },
    describe: (a) => `设置作者注释：「${clip(a?.text, 120)}」${a?.enabled === false ? "（同时关闭）" : ""}`,
    run(args = {}){
      const card = needCard();
      card.data.extensions = card.data.extensions || {};
      const text = String(args.text || "").trim();
      if (!text) throw new Error("注释内容不能为空");
      card.data.extensions.authorNote = {
        enabled: args.enabled !== false,
        text,
        depth: Math.max(1, Math.min(parseInt(args.depth) || 4, 30)),
      };
      card.updatedAt = Date.now();
      saveCard(card);
      return { 结果: "作者注释已写入，下一拍生效", 内容: clip(text, 200) };
    },
  },

  rewrite_last_reply: {
    label: "改写最后一条 AI 回复",
    write: true,
    args: { text: "新的回复全文" },
    describe: (a) => `把最后一条 AI 回复整体替换为 ${String(a?.text || "").length} 字的新内容`,
    run(args = {}){
      const text = String(args.text || "").trim();
      if (!text) throw new Error("新内容不能为空");
      const h = state.session.history;
      let idx = -1;
      for (let i = h.length - 1; i >= 0; i--){ if (h[i].role === "assistant"){ idx = i; break; } }
      if (idx < 0) throw new Error("当前没有 AI 回复可改");
      const before = h[idx].content.length;
      h[idx].content = text;
      h[idx].edited = true;
      saveChatHistory(state.session.cardId, h);
      return { 结果: "已替换最后一条回复", 原长度: before, 新长度: text.length };
    },
  },

  add_quick_reply: {
    label: "加一个快捷回复按钮",
    write: true,
    args: { label: "按钮文字", text: "点击后填入的内容", autoSend: "是否直接发送" },
    describe: (a) => `新增快捷回复「${a?.label}」`,
    run(args = {}){
      const card = needCard();
      card.data.extensions = card.data.extensions || {};
      const list = card.data.extensions.quickReplies || [];
      const label = String(args.label || "").trim();
      const text = String(args.text || "").trim();
      if (!label || !text) throw new Error("按钮文字和内容都不能为空");
      list.push({ id: genId("qr"), label, text, autoSend: !!args.autoSend });
      card.data.extensions.quickReplies = list;
      card.updatedAt = Date.now();
      saveCard(card);
      return { 结果: `已新增快捷回复「${label}」`, 当前共: list.length };
    },
  },
};

/* ============== 给模型的说明文本 ============== */
export function actionsSpec(){
  const read = [], write = [];
  for (const [name, a] of Object.entries(ACTIONS)){
    const argStr = Object.keys(a.args || {}).length
      ? "参数：" + Object.entries(a.args).map(([k, v]) => `${k}（${v}）`).join("；")
      : "无参数";
    (a.write ? write : read).push(`- ${name}：${a.describe({})}。${argStr}`);
  }
  return `【可用动作】
你可以在回复**末尾**发起动作，让工具替用户执行。格式（必须是合法 JSON，可放在 \`\`\`json 代码块里）：

{"action":"动作名","args":{...}}

规则：
1. 一次回复最多 2 个动作；动作块放在正文之后，正文照常回答用户。
2. **只读动作**会立刻执行并把结果显示给你（下一条消息里能看到结果）；**写入动作**不会自己执行，会先弹给用户确认，用户点「确认执行」才生效。所以你写完动作后，正文里要说明"这需要你确认"。
3. 只读动作（随便用）：
${read.join("\n")}
4. 写入动作（需用户确认）：
${write.join("\n")}
5. 严禁尝试读写 API Key、模型端点、或清空数据——没有这些动作，参数里出现也会被直接拒绝。
6. 用户说"改一下…/帮我设置…/把预设改成…"时，用具体参数调一次写入动作，不要只给建议。
7. 不确定当前状态时，先调只读动作（如 get_preset / get_prompt），看到结果再决定。`;
}

/* ============== 解析回复里的动作 ============== */
/**
 * 从模型回复里抽出所有动作。用花括号配对扫描，避免 JSON 里嵌套 {} 时被正则截断。
 */
export function extractActions(text){
  const out = [];
  const src = String(text || "");
  let i = 0;
  while (i < src.length){
    const start = src.indexOf("{", i);
    if (start < 0) break;
    // 花括号配对
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = start; j < src.length; j++){
      const ch = src[j];
      if (inStr){
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"'){ inStr = true; continue; }
      if (ch === "{") depth++;
      else if (ch === "}"){
        depth--;
        if (depth === 0){ end = j; break; }
      }
    }
    if (end < 0) break;
    const raw = src.slice(start, end + 1);
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj.action === "string" && ACTIONS[obj.action]){
        out.push({ action: obj.action, args: obj.args || {}, raw });
      }
    } catch {}
    i = end + 1;
  }
  return out;
}

/** 把动作块从展示文本里去掉（聊天里不显示原始 JSON） */
export function stripActionBlocks(text, actions){
  let s = String(text || "");
  for (const a of actions) s = s.replace(a.raw, "");
  // 清掉可能残留的空代码块
  s = s.replace(/```(?:json|JSON)?\s*```/g, "").trim();
  return s;
}

/* ============== 执行 ============== */
export function runAction(name, args){
  const a = ACTIONS[name];
  if (!a) throw new Error(`未知动作：${name}`);
  assertSafe(args);
  return a.run(args || {});
}

/** 生成确认框要显示的人话摘要 */
export function describeAction(name, args){
  const a = ACTIONS[name];
  if (!a) return `未知动作 ${name}`;
  try {
    return a.describe(args || {});
  } catch {
    return a.label;
  }
}

export function isWriteAction(name){
  return !!ACTIONS[name]?.write;
}
