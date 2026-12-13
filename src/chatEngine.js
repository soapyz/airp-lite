// chatEngine.js - 对话引擎
import { state, loadCard, saveChatHistory, loadChatHistory, getEffectiveUserPersona } from "./store.js";
import { callLLM, abortCurrent, isAbortError } from "./api.js";
import { buildMessages } from "./promptBuilder.js";
import * as loreEngine from "./loreEngine.js";
import { toast, genId } from "./utils.js";
import { getActivePreset } from "./presetManager.js";
import { resolveTargetLang, detectCardLang, langLabel } from "./lang.js";

/** 加载当前卡的对话历史到 session */
export function loadSessionHistory(cardId){
  state.session.cardId = cardId;
  state.session.history = loadChatHistory(cardId) || [];
  state.session.loreActive = { entryIds: [], injectedText: "", tokens: 0 };
  state.session.streaming = false;
  state.session.error = null;

  // 如果是新会话（无历史），自动推入开场白
  if (state.session.history.length === 0){
    const card = loadCard(cardId);
    if (card){
      const greeting = pickGreeting(card);
      if (greeting){
        state.session.history.push({
          role: "assistant",
          content: greeting.content,
          ts: Date.now(),
          _isGreeting: true,
          _greetIdx: greeting.idx,
        });
        saveChatHistory(cardId, state.session.history);
      }
    }
  }
}

/** 列出这张卡的所有开场白（first_mes 排第一，然后是 alternate_greetings） */
export function listGreetings(card){
  const d = card?.data || card || {};
  const out = [];
  if (d.first_mes && String(d.first_mes).trim()){
    out.push({ idx: 0, content: String(d.first_mes).trim(), label: "开场 1（主）" });
  }
  if (Array.isArray(d.alternate_greetings)){
    let n = 1;
    d.alternate_greetings.forEach((g, i) => {
      if (!g || !String(g).trim()) return;
      n += 1;
      out.push({ idx: i + 1, content: String(g).trim(), label: `开场 ${n}（备选）` });
    });
  }
  return out;
}

/** 从 first_mes 和 alternate_greetings 中挑一条开场白 */
function pickGreeting(card, index = -1){
  const list = listGreetings(card);
  if (list.length === 0) return null;
  if (index >= 0 && index < list.length) return list[index];
  // 随机选一条（first_mes 权重 2 倍）
  const pool = [...list, list[0]];
  return pool[Math.floor(Math.random() * pool.length)];
}

/** 发送用户消息 */
export async function send(userText, callbacks = {}){
  if (state.session.streaming){
    toast("上一条还在生成中…", "err");
    callbacks.onFinally?.();   // 必须收尾，否则「停止」按钮会一直停在生成态
    return;
  }
  const cardId = state.session.cardId;
  if (!cardId){ toast("请先选择一张卡片", "err"); callbacks.onFinally?.(); return; }
  const card = loadCard(cardId);
  if (!card){ toast("卡片加载失败", "err"); callbacks.onFinally?.(); return; }
  if (!userText || !userText.trim()){ callbacks.onFinally?.(); return; }

  const text = userText.trim();
  state.session.streaming = true;
  state.session.error = null;
  callbacks.onStart?.();

  // 这几个必须声明在 try 外面：catch 是 try 的兄弟块，不是子块，
  // try 里 const 声明的东西在 catch 里根本看不见（会直接 ReferenceError，
  // 于是"失败也没留下占位"—— 这正是问答消失的第二层原因）。
  let assistantMsg = null;
  let assistantText = "";
  let assistantReasoning = "";

  try {
    // 1. push user 消息
    const userMsg = { role: "user", content: text, ts: Date.now() };
    state.session.history.push(userMsg);

    // 2. 世界书扫描（基于 history 末尾 + 当前输入）
    const preset = getActivePreset();
    const scanDepth = card.lorebook?.scanDepth || 16;
    const scanText = state.session.history.slice(-scanDepth).map(m => m.content).join("\n") + "\n" + text;
    const scanResult = loreEngine.scan(scanText, card.lorebook, {
      allowRecursion: !!card.lorebook?.recursiveScanning,
    });
    state.session.loreActive = {
      entryIds: scanResult.entries.map(e => e.id),
      injectedText: scanResult.injectedText,
      tokens: scanResult.totalTokens,
    };
    callbacks.onLoreUpdate?.(scanResult);

    // 3. 构建 messages
    const built = buildMessages({
      card,
      history: state.session.history.slice(0, -1), // 不包括刚 push 的 user（单独传）
      userInput: text,
      scanText,
    });
    let { messages, totalTokens } = built;
    const targetLang = built.targetLang;
    callbacks.onPromptBuilt?.({ messages, totalTokens });

    // 4. 调 API（流式）
    // 思考内容单独留一份：以前只在前端"思考中…"提示里活了几秒，
    // 一渲染就没了（历史里根本没存）。现在跟着消息一起落盘，随时能回看。
    assistantMsg = {
      role: "assistant", content: "", ts: Date.now(),
      _lore: scanResult.entries.map(e => e.id),
      // 记录生成时的上下文参数。swipe 对比视图靠它回答"这一版为什么更好"
      _meta: {
        temperature: preset.temperature,
        maxTokens: preset.maxTokens,
        promptTokens: totalTokens,
        loreHits: scanResult.entries.map(e => e.name || e.id),
        lang: targetLang,
        model: state.apiCfg?.model || "",
        presetName: preset.name || "",
        stats: null,
      },
    };
    // onStats 走旁路：不影响 callLLM 的返回值契约，统计信息直接挂到消息上
    const streamStats = (s) => {
      assistantMsg._meta.stats = s;
      callbacks.onStats?.(s);
    };
    const streamedText = await callLLM(messages, {
      stream: true,
      temperature: preset.temperature,
      maxTokens: preset.maxTokens,
      onStats: streamStats,
      onChunk: (d, full, info) => {
        assistantText = full;
        assistantMsg.content = full;
        if (info?.reasoning) assistantReasoning = info.reasoning;
        callbacks.onChunk?.(d, full, info);
      },
    });
    // 设置里关掉流式时 onChunk 一次都不会触发，正文只能从返回值拿
    if (streamedText) assistantText = streamedText;

    // 4.5 语言漂移自动纠偏（最多一次）
    //     即使把语言硬约束放到了消息末尾，小参数本地模型（7B/8B）仍可能漂移。
    //     这里做一次静默重试：把跑偏的那半句当成反面教材塞回去，通常一次就纠正。
    if (preset.language !== "off" && isLangDrift(assistantText, targetLang)){
      console.warn("[chatEngine] 检测到语言漂移（期望 " + targetLang + "），自动重试一次");
      const retryMessages = [
        ...messages.slice(0, -1),
        {
          role: "assistant",
          content: truncateForRetry(assistantText),
        },
        {
          role: "system",
          content: targetLang === "zh"
            ? "以上回复语言用错了。请重新输出完整回复，**全部使用简体中文**，不要复述上面那段。"
            : `Your previous response used the wrong language. Rewrite the FULL response entirely in ${langLabel(targetLang)}. Do not repeat the previous text.`,
        },
      ];
      assistantText = "";
      // 上一次的统计属于作废的那一版，先清掉再重新累计
      assistantMsg._meta.stats = null;
      assistantMsg._meta.langRetried = true;
      assistantReasoning = "";
      const retriedText = await callLLM(retryMessages, {
        stream: true,
        temperature: preset.temperature,
        maxTokens: preset.maxTokens,
        onStats: streamStats,
        onChunk: (d, full, info) => {
          assistantText = full;
          assistantMsg.content = full;
          if (info?.reasoning) assistantReasoning = info.reasoning;
          callbacks.onChunk?.(d, full, info);
        },
      });
      if (retriedText) assistantText = retriedText;
      // 重试还漂移就认了，但给个提示（不阻断剧情）
      if (isLangDrift(assistantText, targetLang)){
        toast(`模型语言仍不稳定（期望${langLabel(targetLang)}），可换更大的模型或调低温度`, "err");
      }
    }

    // 5. 完成 → push assistant → 持久化
    assistantMsg.content = assistantText;
    if (assistantReasoning.trim()) assistantMsg._reasoning = assistantReasoning;
    state.session.history.push(assistantMsg);
    saveChatHistory(cardId, state.session.history);
    callbacks.onDone?.(assistantMsg);

    // 6. 后置任务：摘要 + 故事状态，合并为一次 LLM 调用（省一半请求）
    //    原来这里是单独调一次 updateStoryStateAfterTurn，现在统一走 summaryEngine，
    //    由它判断"是否够轮数了"再发请求，避免每拍都多打一次接口。
    import("./summaryEngine.js").then(async m => {
      if (m.shouldUpdateSummary(cardId)){
        await m.updateSummaryAndStory(cardId).catch(() => {});
        // 更新完通知故事面板刷新
        document.dispatchEvent(new CustomEvent("airp:story-updated", { detail: { cardId } }));
      }
    }).catch(() => {});
  } catch (e) {
    // 用户主动点「停止生成」：已生成的部分要留下来，不能当失败处理
    if (isAbortError(e)){
      const partial = (assistantMsg?.content || "").trim();
      if (partial){
        assistantMsg.content = partial;
        assistantMsg._stopped = true;
        if (assistantReasoning.trim()) assistantMsg._reasoning = assistantReasoning;
        state.session.history.push(assistantMsg);
        saveChatHistory(cardId, state.session.history);
        callbacks.onDone?.(assistantMsg);
        toast("已停止生成，保留已生成的部分", "ok");
      } else {
        // 一个字都还没出（多半在思考阶段就停了）→ 弹掉这条 user，方便重发
        if (state.session.history[state.session.history.length - 1]?.role === "user"){
          state.session.history.pop();
        }
        saveChatHistory(cardId, state.session.history);
        callbacks.onAborted?.();
        toast("已停止生成", "ok");
      }
      state.session.error = null;
      return;
    }
    state.session.error = e.message;
    // ------------------------------------------------------------------
    // 关键修复：失败时**绝不把刚发的 user 消息删掉**。
    // 旧逻辑是 pop() 掉 user，页面重绘后「刚问的问题 + 那条回答」一起消失，
    // 用户看到的就是聊天记录凭空少了两条（尤其思考吃满预算、正文为空时必现）。
    // 现在改成留一条失败占位：问题还在、思考过程也在，点「重试」就能原地重发。
    // assistantMsg 可能还没建起来（例如 buildMessages 就抛了），这里补一个兜底。
    const failedMsg = assistantMsg || {
      role: "assistant", content: "", ts: Date.now(),
      _lore: [], _meta: { stats: null },
    };
    failedMsg.content = "";
    failedMsg._failed = true;
    failedMsg._error = String(e.message || e);
    failedMsg._errorCode = e.code || "";
    if (e.reasoning || assistantReasoning){
      failedMsg._reasoning = e.reasoning || assistantReasoning;
    }
    state.session.history.push(failedMsg);
    saveChatHistory(cardId, state.session.history);
    callbacks.onError?.(e);
    toast(
      e.code === "THINKING_ONLY"
        ? "思考完了但正文是空的：思考过程已保留，点气泡里的「重试」或调大单次输出上限"
        : "生成失败：" + e.message.slice(0, 100),
      "err"
    );
  } finally {
    state.session.streaming = false;
    callbacks.onFinally?.();
  }
}

/**
 * 重试末尾那条失败的回合。
 * 把「失败占位 assistant + 对应的 user」一起摘掉再重新 send，
 * 这样 prompt 里不会留下空回复，也不会出现两条挨着的 user。
 */
export async function retryFailed(callbacks = {}){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  if (state.session.streaming){ toast("上一条还在生成中…", "err"); return false; }
  const h = state.session.history;
  const last = h[h.length - 1];
  if (!last || !last._failed){ toast("末尾没有失败的回复", "err"); return false; }
  const failed = h.pop();
  const prev = h[h.length - 1];
  if (!prev || prev.role !== "user"){
    // 没有对应的用户输入（理论上不会发生），把占位放回去，别破坏历史
    h.push(failed);
    toast("找不到对应的问题，无法重试", "err");
    return false;
  }
  const text = prev.content;
  h.pop();
  saveChatHistory(cardId, h);
  await send(text, callbacks);
  return true;
}

/** 停止当前生成（供工具栏按钮调用） */
export function stopGeneration(){  abortCurrent();
  // 注意：不在这里把 streaming 置 false。
  // send() 的 finally 会负责收尾；提前置 false 会让用户能立刻再发一条，
  // 而此时旧请求的 catch 还在跑，容易把 history 弄乱。
}

/** 图片消息：正文为空，靠 _image 承载。不进 prompt、不参与 swipe / 撤回配对 */
export function isImageMsg(msg){
  return !!(msg && msg._image);
}

/** 把一张生成的插图写进聊天历史（以前只塞 DOM，换个对话就再也找不着） */
export function appendImageMessage(imageMeta){
  const cardId = state.session.cardId;
  if (!cardId) return -1;
  state.session.history.push({
    role: "assistant",
    content: "",
    ts: Date.now(),
    _image: imageMeta,
  });
  saveChatHistory(cardId, state.session.history);
  return state.session.history.length - 1;
}

/**
 * 展开 / 收起一张插图。
 *
 * 折叠状态存在消息自己身上（`_image.collapsed`），所以换对话回来还保持你上次的手动选择：
 * 新图按设置决定初始状态，之后你说收就收、说开就开，不会被"自动"反复顶回去。
 */
export function setImageCollapsed(idx, collapsed){
  const cardId = state.session.cardId;
  const msg = state.session.history[idx];
  if (!cardId || !isImageMsg(msg)) return false;
  if (msg._image.collapsed === !!collapsed) return false;
  msg._image.collapsed = !!collapsed;
  saveChatHistory(cardId, state.session.history);
  return true;
}

/** 批量展开 / 收起当前对话里的所有插图。返回改动的条数 */
export function setAllImagesCollapsed(collapsed){
  const cardId = state.session.cardId;
  if (!cardId) return 0;
  let n = 0;
  for (const m of state.session.history){
    if (!isImageMsg(m)) continue;
    if (m._image.collapsed === !!collapsed) continue;
    m._image.collapsed = !!collapsed;
    n++;
  }
  if (n) saveChatHistory(cardId, state.session.history);
  return n;
}

/** 删除图片消息，并回收不再被任何地方引用的图 */
export async function deleteImageMessage(idx){
  const cardId = state.session.cardId;
  const msg = state.session.history[idx];
  if (!cardId || !isImageMsg(msg)) return false;
  const aid = msg._image.avatarId;
  state.session.history.splice(idx, 1);
  saveChatHistory(cardId, state.session.history);
  if (aid){
    try {
      const m = await import("./avatarManager.js");
      await m.releaseAvatarIfUnused(aid);
    } catch (e){ console.warn("[chatEngine] 回收插图失败", e); }
  }
  return true;
}

/** 撤回上一轮（弹掉最后两条：user + assistant） */
export function rewind(){
  const cardId = state.session.cardId;
  if (!cardId) return;
  const h = state.session.history;
  if (h.length === 0){ toast("没有可撤回的对话", "err"); return; }
  // 末尾的插图不属于"一轮对话"，先跳过；它们会跟着这一轮一起被删掉
  let end = h.length - 1;
  while (end >= 0 && isImageMsg(h[end])) end--;
  if (end < 0){
    h.splice(0);
    saveChatHistory(cardId, h);
    toast("已清空插图", "ok");
    return;
  }
  let removeFrom = end;
  if (end >= 1 && h[end - 1].role === "user" && h[end].role === "assistant") removeFrom = end - 1;
  h.splice(removeFrom);
  saveChatHistory(cardId, h);
  toast("已撤回上一轮", "ok");
}

/** 重新生成最后一条 assistant 消息（保留旧版本到 swipes，形成分支） */
export async function regenerate(callbacks = {}){
  const cardId = state.session.cardId;
  if (!cardId) return;
  const h = state.session.history;
  if (h.length === 0){ toast("没有对话", "err"); return; }
  // 找到最后一条 assistant 消息（跳过插图和失败占位 —— 它们 role 也是 assistant）
  let lastAssistantIdx = -1;
  for (let i = h.length - 1; i >= 0; i--){
    if (h[i].role === "assistant" && !isImageMsg(h[i]) && !h[i]._failed){ lastAssistantIdx = i; break; }
  }
  if (lastAssistantIdx < 0){ toast("找不到可重生成的 assistant 消息", "err"); return; }
  // 找到这条 assistant 之前的 user 消息
  let lastUserIdx = -1;
  for (let i = lastAssistantIdx - 1; i >= 0; i--){
    if (h[i].role === "user"){ lastUserIdx = i; break; }
  }
  if (lastUserIdx < 0){ toast("找不到对应的 user 消息", "err"); return; }
  const lastUserText = h[lastUserIdx].content;

  // 把当前 assistant 内容存到 swipes（形成分支）
  const oldAssistant = h[lastAssistantIdx];
  if (!oldAssistant.swipes){
    oldAssistant.swipes = [{
      content: oldAssistant.content,
      ts: oldAssistant.ts,
      meta: oldAssistant._meta || null,
      reasoning: oldAssistant._reasoning || "",
    }];
    oldAssistant.activeSwipe = 0;
  }

  // 事务式：整段历史拍快照，只有真正生成成功才提交。
  // 原来的写法是"先截断并落盘、再生成"，一旦生成失败或用户中断在思考阶段，
  // 旧回复既不在 memory 也不在磁盘，刷一下就永久没了。
  const snapshot = structuredClone(h);
  const oldSwipes = structuredClone(oldAssistant.swipes);
  let committed = false;

  // 截断到 lastUserIdx —— 注意是 lastUserIdx，不是 lastAssistantIdx。
  // 因为下面调用的 send() 内部会自己 push 一条 user；如果保留原 user 再截，
  // history 里就会出现两条一模一样的 user 消息，污染后续所有 prompt。
  state.session.history = h.slice(0, lastUserIdx);

  try {
    // 重新发送
    await send(lastUserText, {
      ...callbacks,
      onDone: (newMsg) => {
        // 把新内容追加到 swipes
        // 注意：send 内部 push 了新 assistant，history 末尾就是它
        const newLast = state.session.history[state.session.history.length - 1];
        if (newLast && newLast.role === "assistant"){
          // 把 swipes 从旧消息继承过来；被停止的那次也保留（标注一下），方便对比
          newLast.swipes = [...oldSwipes, {
            content: newLast.content,
            ts: newLast.ts,
            stopped: newLast._stopped || false,
            meta: newLast._meta || null,
            reasoning: newLast._reasoning || "",
          }];
          newLast.activeSwipe = newLast.swipes.length - 1;
          saveChatHistory(cardId, state.session.history);
        }
        committed = true;
        callbacks.onDone?.(newMsg);
      },
    });
  } finally {
    if (!committed){
      // 回滚：旧回复原样复现，刷新也不丢
      state.session.history = snapshot;
      saveChatHistory(cardId, snapshot);
      console.warn("[chatEngine] 重生成未成功，已回滚到生成前的对话");
    }
  }
}

/** 切换指定消息的 swipe 分支 */
export function setActiveSwipe(msgIdx, swipeIdx){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  const msg = state.session.history[msgIdx];
  if (!msg || msg.role !== "assistant" || isImageMsg(msg)) return false;
  if (!msg.swipes || swipeIdx < 0 || swipeIdx >= msg.swipes.length) return false;
  msg.activeSwipe = swipeIdx;
  msg.content = msg.swipes[swipeIdx].content;
  // 思考过程也属于"这一版"，切版本时一起换，否则会把 A 版的推理挂在 B 版答案上
  msg._reasoning = msg.swipes[swipeIdx].reasoning || "";
  if (msg.swipes[swipeIdx].meta) msg._meta = msg.swipes[swipeIdx].meta;
  saveChatHistory(cardId, state.session.history);
  return true;
}

/** 删除某个 swipe 版本（至少保留一版） */
export function deleteSwipe(msgIdx, swipeIdx){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  const msg = state.session.history[msgIdx];
  if (!msg || !Array.isArray(msg.swipes)) return false;
  if (msg.swipes.length <= 1) return false;
  msg.swipes.splice(swipeIdx, 1);
  const active = Math.min(msg.activeSwipe || 0, msg.swipes.length - 1);
  msg.activeSwipe = active;
  msg.content = msg.swipes[active].content;
  msg._reasoning = msg.swipes[active].reasoning || "";
  if (msg.swipes[active].meta) msg._meta = msg.swipes[active].meta;
  saveChatHistory(cardId, state.session.history);
  return true;
}

/** 改写某个 swipe 版本的正文 */
export function updateSwipe(msgIdx, swipeIdx, text){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  const msg = state.session.history[msgIdx];
  if (!msg || !Array.isArray(msg.swipes) || !msg.swipes[swipeIdx]) return false;
  msg.swipes[swipeIdx].content = text;
  msg.swipes[swipeIdx].edited = true;
  if (msg.activeSwipe === swipeIdx){
    msg.content = text;
    msg.edited = true;
  }
  saveChatHistory(cardId, state.session.history);
  return true;
}

/* ============== 分支快照 / 撤销 ============== */
// 截断是不可逆的，而"从这里分支"又是个一点就删的按钮。每次截断前把整段历史
// 拍一份到 localStorage，配一个 10 秒撤销窗口 —— 误点不至于直接损失几小时剧情。
const branchKey = cardId => "airp_branch_" + cardId;

function saveBranchSnapshot(cardId, history){
  try {
    localStorage.setItem(branchKey(cardId), JSON.stringify({ ts: Date.now(), history }));
    return true;
  } catch (e){
    console.warn("[chatEngine] 分支快照写入失败（可能超出 localStorage 配额）", e);
    return false;
  }
}

/** 是否有可撤销的截断快照 */
export function hasBranchSnapshot(cardId = state.session.cardId){
  if (!cardId) return false;
  try { return !!localStorage.getItem(branchKey(cardId)); } catch { return false; }
}

/** 撤销最近一次截断，返回恢复后的消息条数（0 = 没有快照 / 失败） */
export function undoBranch(){
  const cardId = state.session.cardId;
  if (!cardId) return 0;
  let snap = null;
  try {
    const raw = localStorage.getItem(branchKey(cardId));
    if (!raw) return 0;
    snap = JSON.parse(raw);
  } catch { return 0; }
  if (!snap || !Array.isArray(snap.history)) return 0;
  state.session.history = snap.history;
  saveChatHistory(cardId, state.session.history);
  try { localStorage.removeItem(branchKey(cardId)); } catch {}
  return snap.history.length;
}

/**
 * 从指定消息位置创建分支（截断到这条消息为止，从新方向继续）
 * @returns {number} 被收起的消息条数（0/false = 没有可截断的内容）
 */
export function branchFrom(msgIdx){
  const cardId = state.session.cardId;
  if (!cardId) return 0;
  const h = state.session.history;
  if (msgIdx < 0 || msgIdx >= h.length) return 0;
  const dropped = h.length - (msgIdx + 1);
  if (dropped <= 0) return 0;
  saveBranchSnapshot(cardId, h);
  state.session.history = h.slice(0, msgIdx + 1);
  saveChatHistory(cardId, state.session.history);
  return dropped;
}

/**
 * 重写「中间的某一条」回复（不只是最后一条）。
 *
 * 和 regenerate() 的区别：那条会保留旧回复做 swipe 对比，但只作用于末尾；
 * 这条是把这一条连同后面的剧情一起收进快照，重新生成 —— 因为旧回复一旦改动，
 * 后面所有内容都建立在不存在的上下文上了，留着反而误导。
 */
export async function regenerateAt(msgIdx, callbacks = {}){
  const cardId = state.session.cardId;
  if (!cardId) return;
  if (state.session.streaming){ toast("上一条还在生成中…", "err"); return; }
  const h = state.session.history;
  const msg = h[msgIdx];
  if (!msg || msg.role !== "assistant" || isImageMsg(msg)){
    toast("这条不是可重写的回复", "err");
    return;
  }
  let userIdx = -1;
  for (let i = msgIdx - 1; i >= 0; i--){
    if (h[i].role === "user"){ userIdx = i; break; }
  }
  if (userIdx < 0){ toast("这条回复前面没有用户输入，无法重写", "err"); return; }
  const userText = h[userIdx].content;
  const dropped = h.length - (msgIdx + 1);

  const snapshot = structuredClone(h);
  saveBranchSnapshot(cardId, h);
  let committed = false;
  state.session.history = h.slice(0, userIdx);

  try {
    await send(userText, {
      ...callbacks,
      onDone: (m) => { committed = true; callbacks.onDone?.(m); },
    });
    if (dropped > 0){
      const { toastAction } = await import("./utils.js");
      toastAction(
        `已重写这条回复，后面 ${dropped} 条收进了快照`,
        "撤销",
        () => {
          if (undoBranch()) document.dispatchEvent(new CustomEvent("airp:history-restored"));
        },
        12000
      );
    }
  } finally {
    if (!committed){
      state.session.history = snapshot;
      saveChatHistory(cardId, snapshot);
      console.warn("[chatEngine] 重写未成功，已回滚");
    }
  }
}

/**
 * 开始新对话 —— 对应 SillyTavern 的「新聊天」。
 *
 * 和老「清空」的区别是：清空把 history 变成**空数组**，
 * 于是开场白也没了，界面一片空白，看着像坏了；
 * 而且渲染逻辑只在「加载会话时发现历史为空」才补开场白，
 * 所以清空之后不切换卡片、不刷新页面，就一直是空白。
 *
 * @param {{keepGreeting?:boolean, greetingIndex?:number, silent?:boolean}} opts
 */
export function startNewChat(opts = {}){
  const cardId = state.session.cardId;
  if (!cardId) return { ok: false, reason: "no-card" };
  const keepGreeting = opts.keepGreeting !== false;
  const next = [];
  if (keepGreeting){
    const card = loadCard(cardId);
    const g = pickGreeting(card, opts.greetingIndex ?? -1);
    if (g){
      next.push({
        role: "assistant",
        content: g.content,
        ts: Date.now(),
        _isGreeting: true,
        _greetIdx: g.idx,
      });
    }
  }
  state.session.history = next;
  state.session.error = null;
  state.session.loreActive = { entryIds: [], injectedText: "", tokens: 0 };
  saveChatHistory(cardId, next);
  import("./summaryEngine.js").then(m => m.clearSummary(cardId)).catch(() => {});
  if (!opts.silent){
    toast(next.length ? "已开始新对话" : "已清空全部对话", "ok");
  }
  return { ok: true, kept: next.length > 0 };
}

/** 清空当前卡对话（保留开场白 —— 和「新对话」一致，避免清完是空白页） */
export function clearHistory(){
  const cardId = state.session.cardId;
  if (!cardId) return;
  startNewChat({ keepGreeting: true });
}

/** 让 AI 以用户身份生成一条候选回复（填入输入框，不直接发送） */
export async function suggestReply(callbacks = {}){
  if (state.session.streaming){
    toast("上一条还在生成中…", "err");
    callbacks.onFinally?.();
    return;
  }
  const cardId = state.session.cardId;
  if (!cardId){ toast("请先选择一张卡片", "err"); callbacks.onFinally?.(); return; }
  const card = loadCard(cardId);
  if (!card){ toast("卡片加载失败", "err"); callbacks.onFinally?.(); return; }

  state.session.streaming = true;
  callbacks.onStart?.();
  try {
    const preset = getActivePreset();
    const userName = preset.userName || "你";
    const charName = card.data.name || "角色";

    // 取最近 10 条对话作为上下文
    const recentHistory = state.session.history.slice(-10);
    const historyText = recentHistory.map(m => {
      const speaker = m.role === "user" ? userName : (m.role === "assistant" ? charName : "旁白");
      return `【${speaker}】${(m.content || "").slice(0, 300)}`;
    }).join("\n");

    const systemPrompt = `你正在帮用户（${userName}）草拟一条回复。

【角色信息】
用户正在与 ${charName} 进行角色扮演/小说创作。
${charName} 的背景：${(card.data.description || "").slice(0, 300)}

【最近对话】
${historyText || "（尚无对话历史，这是开场）"}

【任务】
以 ${userName} 的口吻，写一条自然的下一句回复。
要求：
- 第一人称（我/咱/等），与上述对话风格一致
- 长度 30-150 字
- 推动剧情往前走（行动、提问、表态都可以）
- 不要复述 ${charName} 刚说过的话
- 不要加任何前缀后缀（不要"我建议"、"候选回复："等），直接给正文
- 严格简体中文`;

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "请给出一条候选回复：" },
    ];

    let full = "";
    const streamed = await callLLM(messages, {
      stream: true,
      temperature: 0.9,
      // 原来是 250：思考型模型会先吐几百 token 的 reasoning_content，
      // 250 常被吃得一干二净，正文一个字都不剩 —— 这就是"不吐字"的直接原因。
      maxTokens: 800,
      onChunk: (d, f, info) => {
        full = f;
        // info 必须透传：里面带着 reasoning，UI 才能提示"正在思考 N 字"，
        // 否则思考那几秒界面完全没反应，看着像卡死。
        callbacks.onChunk?.(d, f, info);
      },
    });
    if (streamed) full = streamed;

    const text = String(full || "").trim();
    if (!text){
      toast("模型没返回正文（预算可能全花在思考上了）。到 API 设置把「思考模式」关掉再试。", "err");
      callbacks.onError?.(new Error("空回复"));
      return;
    }
    callbacks.onDone?.(text);
  } catch (e) {
    // 用户点「停止」不算失败，别弹"生成失败"
    if (isAbortError(e)){
      toast("已停止", "ok");
      return;
    }
    callbacks.onError?.(e);
    toast("草稿生成失败：" + e.message.slice(0, 100), "err");
  } finally {
    state.session.streaming = false;
    callbacks.onFinally?.();
  }
}

/** 编辑指定消息的内容（也支持同时修改其 swipe 版本） */
export function editMessage(msgIdx, newContent, opts = {}){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  const msg = state.session.history[msgIdx];
  if (!msg) return false;
  const text = String(newContent == null ? "" : newContent);
  if (!text.trim()) return false;

  msg.content = text;
  msg.editedAt = Date.now();

  // 如果这条消息有 swipe，且它停在某个版本上，同步更新那个版本，避免切换后内容回退
  if (Array.isArray(msg.swipes) && msg.swipes.length){
    const si = msg.activeSwipe ?? 0;
    if (msg.swipes[si]) msg.swipes[si].content = text;
  }
  saveChatHistory(cardId, state.session.history);
  return true;
}

/** 删除单条消息 */
export function deleteMessage(msgIdx){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  if (msgIdx < 0 || msgIdx >= state.session.history.length) return false;
  state.session.history.splice(msgIdx, 1);
  saveChatHistory(cardId, state.session.history);
  return true;
}

/** 在某条消息之后插入一条（用于补写/插入旁白） */
export function insertMessageAfter(msgIdx, msg){
  const cardId = state.session.cardId;
  if (!cardId) return false;
  const at = Math.min(Math.max(msgIdx + 1, 0), state.session.history.length);
  state.session.history.splice(at, 0, { ts: Date.now(), ...msg });
  saveChatHistory(cardId, state.session.history);
  return true;
}

/** 估算当前会话的 prompt token 数（用于状态栏显示） */
export function estimateCurrentPromptTokens(){
  const cardId = state.session.cardId;
  if (!cardId) return 0;
  const card = loadCard(cardId);
  if (!card) return 0;
  const { totalTokens } = buildMessages({
    card,
    history: state.session.history,
    userInput: null,
    scanText: state.session.history.slice(-(card.lorebook?.scanDepth || 16)).map(m => m.content).join("\n"),
  });
  return totalTokens;
}

/* ============== 语言漂移检测 ============== */
/**
 * 判断输出是否偏离目标语言。
 * 只统计"字母/汉字级别"的占比，不看标点与数字，避免误判。
 * @param {string} text AI 输出
 * @param {"zh"|"en"|"ja"|"ko"|"ru"} target 期望语言
 */
export function isLangDrift(text, target){
  if (!text || !target) return false;
  const s = String(text);
  let cjk = 0, kana = 0, hangul = 0, cyr = 0, latin = 0;
  for (let i = 0; i < s.length; i++){
    const c = s.charCodeAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
    else if (c >= 0x3040 && c <= 0x30ff) kana++;
    else if (c >= 0xac00 && c <= 0xd7af) hangul++;
    else if (c >= 0x0400 && c <= 0x04ff) cyr++;
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) latin++;
  }
  const total = cjk + kana + hangul + cyr + latin;
  if (total < 40) return false;    // 太短，不判（可能是选项按钮或纯符号）
  const r = n => n / total;

  switch (target){
    case "zh":
      // 汉字占比不到 55% → 漂移（正常中文叙事里英文字母占比很低）
      return r(cjk) < 0.55;
    case "en":
      // 拉丁字母占比不到 70%，或出现成规模的汉字（> 8% 且超过 15 个字） → 漂移
      return r(latin) < 0.70 || (cjk > 15 && r(cjk) > 0.08);
    case "ja":
      return (r(kana) + r(cjk)) < 0.60 || r(latin) > 0.35;
    case "ko":
      return r(hangul) < 0.45;
    case "ru":
      return r(cyr) < 0.45;
    default:
      return false;
  }
}

/** 给重试提示用：截断前文，避免把整段错误语言又塞回去浪费 token */
function truncateForRetry(text){
  const s = String(text || "").trim();
  if (s.length <= 600) return s;
  return s.slice(0, 300) + "\n…（截断）…\n" + s.slice(-300);
}

/* ============== 生成式选项 ============== */

/** 去掉正文里已有的编号选项行 —— 拿去当素材时它们只会让模型照着抄 */
function stripNumberedLines(text){
  return String(text || "").replace(/^\s*\d+\s*[.、)）．:：].*$/gm, "").trim();
}

/**
 * 让 AI 针对当前剧情重新提几个「接下来能做什么」。
 * 只返回字符串数组，不发消息、不动历史 —— 由调用方渲染成按钮。
 */
export async function generateChoices(count = 3){
  const cardId = state.session.cardId;
  if (!cardId) throw new Error("请先选择一张卡片");
  const h = state.session.history;
  let last = null;
  for (let i = h.length - 1; i >= 0; i--){
    if (h[i].role === "assistant" && !isImageMsg(h[i])){ last = h[i]; break; }
  }
  if (!last) throw new Error("还没有 AI 回复，没什么可接的");

  const card = loadCard(cardId);
  const name = card?.data?.name || "角色";
  const recent = stripNumberedLines(last.content).slice(-700);

  const { callLLM } = await import("./api.js");
  const out = await callLLM([
    {
      role: "system",
      content: "你在帮玩家想「接下来可以做什么」。只输出编号列表，不要解释、不要复述剧情。",
    },
    {
      role: "user",
      content:
        `角色：${name}\n最近的剧情：\n"""\n${recent}\n"""\n\n` +
        `写 ${count} 个玩家接下来可以采取的行动或说的话。每个一行，格式严格为「1. 内容」，` +
        `每条 8~24 个字，方向要各不相同（一个推进主线、一个试探关系、一个出其不意）。` +
        `不要照抄剧情里已经发生过的动作。`,
    },
  ], { temperature: 0.9, maxTokens: 300, retries: 0, stream: false });

  const picked = [];
  for (const line of String(out || "").split("\n")){
    const m = line.trim().match(/^\d+\s*[.、)）．:：]\s*(.+)$/);
    if (m && m[1].trim()) picked.push(m[1].trim().replace(/^[*"“”]+|[*"“”]+$/g, ""));
    if (picked.length >= count) break;
  }
  return picked;
}
