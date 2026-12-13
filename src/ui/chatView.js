// ui/chatView.js - 中栏对话视图
import { $, $$, esc, toast, toastAction, avatarColor, onSafeClick, estimateTokens, replacePlaceholders } from "../utils.js";
import { state, loadCard, getEffectiveUserPersona, hasApi } from "../store.js";
import * as chatEngine from "../chatEngine.js";
import { getAvatarUrl } from "../avatarManager.js";
import { pickSprite, refreshSpriteDock } from "../spriteManager.js";
import { renderMarkdown } from "../markdown.js";
import { annotate, buildSources } from "../webTools.js";
import { resolveTargetLang, langLabel } from "../lang.js";
import { getActivePreset } from "../presetManager.js";
import { updateCtxMeter, maybeWarnCtxFull } from "./ctxMeter.js";

/**
 * 渲染对话历史
 *
 * opts.keepScroll：重绘后不要把视口甩到底部。
 *   编辑消息、切 swipe、分支这类"原地修改"必须带它 —— 否则用户改一条靠上的旧消息，
 *   一保存就被滚到最底下，观感上像"点了没生效"。
 * opts.anchorIdx：滚动补偿的锚点消息下标（默认最后一条）。
 */
export function renderChatHistory(opts = {}){
  const log = $("#chat-log");
  if (!log) return;

  // 记下锚点消息在屏幕上的位置，重绘后把它拉回同一位置
  let anchorTop = null;
  const anchorIdx = opts.anchorIdx != null ? opts.anchorIdx : state.session.history.length - 1;
  if (opts.keepScroll){
    const el = log.querySelector(`[data-msg-idx="${anchorIdx}"]`);
    if (el) anchorTop = el.getBoundingClientRect().top;
  }
  const prevScroll = log.scrollTop;

  log.innerHTML = "";
  state.session.history.forEach((msg, idx) => {
    appendMsgDom(log, msg, idx);
  });

  if (anchorTop != null){
    const el = log.querySelector(`[data-msg-idx="${anchorIdx}"]`);
    if (el) log.scrollTop += el.getBoundingClientRect().top - anchorTop;
  } else if (opts.keepScroll){
    log.scrollTop = prevScroll;
  } else {
    scrollToBottom();
  }

  // 大立绘跟着最后一条回复的情绪走
  refreshSpriteDock();
}

/** 清理消息文本：统一换行、折叠多余空行、去首尾空白 */
function normalizeContent(s){
  if (!s) return "";
  return String(s)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")  // 三个以上换行折叠为两个
    .trim();
}

/**
 * 从消息文本中提取末尾的编号选项（如 "1. xxx" "2. yyy"）
 * 支持半角/全角括号与句点：1. 1、 1) 1） 1． 1：
 * 支持选项之间夹空行（预设就是这么要求 AI 的，必须容忍）
 * 返回 { mainText, options: [{num, label, full}] } 或 null
 */
function extractOptions(content){
  if (!content) return null;
  const text = normalizeContent(content);
  const lines = text.split("\n");

  // 从最后一行往前扫，跳过结尾空行
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end--;
  if (end < 0) return null;

  const OPT_RE = /^(\d+)\s*[.、)）．:：]\s*(.+)$/;
  const MAX_BLANK_BETWEEN = 1; // 选项之间允许最多 1 个空行
  const optionLines = [];
  let blockStart = -1;   // 选项块第一行的下标
  let blankRun = 0;      // 当前连续空行数
  let i = end;

  while (i >= 0){
    const line = lines[i].trim();
    if (!line){
      blankRun++;
      if (blankRun > MAX_BLANK_BETWEEN) break; // 空行太多，说明已经离开选项块
      i--;
      continue;
    }
    const m = line.match(OPT_RE);
    if (!m) break; // 非编号行 → 选项块结束
    optionLines.unshift({ num: parseInt(m[1]), label: m[2].trim(), full: line });
    blockStart = i;
    blankRun = 0;
    i--;
  }

  // 至少 2 个选项、最多 8 个，编号必须从 1 开始连续
  if (optionLines.length < 2 || optionLines.length > 8) return null;
  for (let k = 0; k < optionLines.length; k++){
    if (optionLines[k].num !== k + 1) return null;
  }
  // 正文 = 选项块之前的内容（不含紧随选项块的空行）
  let cut = blockStart;
  while (cut > 0 && !lines[cut - 1].trim()) cut--;
  const mainText = lines.slice(0, cut).join("\n").trim();
  return { mainText, options: optionLines };
}

/**
 * 给指定 .content 元素渲染 markdown 内容
 * - 输入是纯文本（可能含 * ** ~~ ` 等 markdown）
 * - 输出是安全的 HTML（已 esc + 白名单 markdown 替换）
 * @param {HTMLElement} contentEl  .content 容器
 * @param {string} rawText        原文
 * @param {Array}  [cites]        联网搜索的引用（DeepSeek 的 annotations）；有就插角标 + 来源列表
 */
function renderContentMarkdown(contentEl, rawText, cites){
  const text = normalizeContent(rawText);
  // 角标必须在 markdown 渲染之前插：API 给的 start/end 索引用的是"原文"的码点位置，
  // 渲染成 HTML 之后再插就对不上了。
  const shown = (cites && cites.length) ? annotate(text, cites) : text;
  contentEl.innerHTML = renderMarkdown(shown);
  renderSources(contentEl, cites);
}

/**
 * 引用角标本身点不动（在 markdown 里塞链接会把正文改脏），
 * 所以正文下方给一份可点的来源清单。重绘前先清旧的，避免编辑/重生成后叠两层。
 */
function renderSources(contentEl, cites){
  const host = contentEl && contentEl.parentElement;
  if (!host) return;
  host.querySelectorAll(".msg-sources").forEach(el => el.remove());
  const list = buildSources(cites);
  if (!list.length) return;
  const box = document.createElement("div");
  box.className = "msg-sources";
  box.innerHTML =
    `<div class="ms-head">来源</div>` +
    list.map(s => `
      <a class="ms-item" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">
        <span class="ms-n">${s.n}</span>
        <span class="ms-t">${esc(s.title)}</span>
        <span class="ms-s">${esc(s.site)}</span>
      </a>`).join("");
  host.appendChild(box);
}

/**
 * 按用户设置的格式包裹选项文本后再发送。
 * 目的：旁白/描述类选项若原样发送，容易被 AI 当成"用户说的话"。
 * - plain    原样
 * - asterisk *斜体*（默认，表示动作/旁白）
 * - quote    “引号”（表示对白）
 * - paren    （括号）
 */
function formatOptionForSend(label){
  const fmt = state.ui.optionSendFormat || "asterisk";
  switch (fmt){
    case "plain": return label;
    case "quote": return "\u201c" + label + "\u201d";
    case "paren": return "\uff08" + label + "\uff09";
    case "asterisk":
    default:
      return "*" + label + "*";
  }
}

/**
 * 点选项之后干什么：填进输入框让人改，还是直接发出去。
 * 默认填空 —— 以前是直接发送，点错一个字就得撤回，所以大家都觉得"按钮不敢碰"。
 */
function useOption(label){
  const input = $("#chat-input");
  if (!input) return;
  input.value = formatOptionForSend(label);
  if (state.ui.optionAction === "send"){
    doSend();
    return;
  }
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  toast("已填入输入框，可改完再发送（双击选项可直发）", "ok");
}

/** 把一组 label 渲染成选项按钮 */
function buildOptionButtons(optionsWrap, options){
  optionsWrap.innerHTML = "";
  options.forEach((o, i) => {
    const label = typeof o === "string" ? o : o.label;
    const num = typeof o === "string" ? i + 1 : (o.num || i + 1);
    const btn = document.createElement("button");
    btn.className = "msg-option-btn";
    btn.dataset.optionLabel = label;
    btn.title = "填入输入框：" + formatOptionForSend(label) + "　（双击直接发送；拖动选字松开不会误触）";
    btn.innerHTML = `
      <span class="msg-option-num">${num}</span>
      <span class="msg-option-label">${esc(label)}</span>
    `;
    // 用 onSafeClick 而不是 onclick ——
    // 用户从正文开始拖动选择文字、在按钮上松手时会触发 click，
    // 而在"直接发送"模式下那一下就会把消息发出去。
    onSafeClick(btn, () => useOption(label));
    btn.ondblclick = (e) => {
      e.preventDefault();
      const input = $("#chat-input");
      if (!input) return;
      input.value = formatOptionForSend(label);
      doSend();
    };
    optionsWrap.appendChild(btn);
  });
}

/**
 * 给一条 assistant 消息挂选项按钮
 * - 在 .bubble 容器内追加 .msg-options（若识别到选项）
 * - 内容区已被替换为剥离选项后的 mainText
 * @param {HTMLElement} msgDiv - .chat-msg 容器
 * @param {string} rawText - 原始文本
 * @returns {boolean} 是否识别到了选项
 */
function attachOptionButtons(msgDiv, rawText){
  // 用户在设置里关掉了「结尾选项按钮」→ 不做识别，原样显示
  if (state.ui.enableOptions === false) return false;
  const extracted = extractOptions(rawText);
  if (!extracted || extracted.options.length < 2) return false;
  const bubble = msgDiv.querySelector(".bubble");
  const contentEl = msgDiv.querySelector(".content");
  if (!bubble || !contentEl) return false;

  // 移除已有的旧选项（避免重复）
  bubble.querySelectorAll(".msg-options").forEach(el => el.remove());

  // 内容替换为剥离选项后的 mainText
  renderContentMarkdown(contentEl, extracted.mainText);

  // 追加按钮
  const optionsWrap = document.createElement("div");
  optionsWrap.className = "msg-options";
  buildOptionButtons(optionsWrap, extracted.options);

  // 结尾选项是模型"随手写的"，经常三个方向雷同或没得选。给一个重掷按钮：
  // 让 AI 从当前剧情重新提一批，不发送、不改历史。
  const reroll = document.createElement("button");
  reroll.className = "msg-option-reroll";
  reroll.type = "button";
  reroll.textContent = "🎲 换一批走向";
  reroll.title = "让 AI 根据当前剧情重新提几个方向（不会发送任何消息）";
  reroll.onclick = async () => {
    reroll.disabled = true;
    const old = reroll.textContent;
    reroll.textContent = "生成中…";
    try {
      const choices = await chatEngine.generateChoices(3);
      if (!choices.length) throw new Error("模型没给出可用的选项");
      buildOptionButtons(optionsWrap, choices);
      optionsWrap.appendChild(reroll);
      reroll.textContent = "🎲 再换一批";
    } catch (e){
      toast("换一批失败：" + String(e.message || e), "err");
      reroll.textContent = old;
    } finally {
      reroll.disabled = false;
    }
  };
  optionsWrap.appendChild(reroll);

  bubble.appendChild(optionsWrap);
  return true;
}

/** 打开消息编辑模态（任意角色都能编辑） */
function openEditModal(msgIdx){
  const msg = state.session.history[msgIdx];
  if (!msg){
    // 以前这里是静默 return —— 用户点半天没反应，以为功能坏了。
    // 下标越界通常是因为这条消息刚被撤回/分支删掉，顺手把视图刷成真实状态。
    toast("这条消息已经不存在了（可能刚被撤回），已刷新对话", "err");
    renderChatHistory({ keepScroll: true });
    return;
  }
  const isAssistant = msg.role === "assistant";
  const card = loadCard(state.session.cardId);
  const charName = card?.data?.name || "AI";
  const userName = getEffectiveUserPersona(state.session.cardId).name || "你";
  const label = msg.role === "user" ? userName : isAssistant ? charName : "系统";

  import("./modal.js").then(({ openModal, closeModal }) => {
    openModal(`
      <div class="modal-mask">
        <div class="modal modal-wide">
          <button class="modal-close" data-close>×</button>
          <h3>编辑消息 · ${esc(label)}</h3>
          <div class="form-row">
            <label>内容（支持 markdown；AI 消息里的编号列表会重新识别成选项按钮）</label>
            <textarea id="me-text" rows="16" style="font-family:inherit;line-height:1.7">${esc(msg.content || "")}</textarea>
            <div class="tip" id="me-stat"></div>
          </div>
          <div class="modal-btns">
            <button class="btn-ghost" id="me-del" style="margin-right:auto;color:var(--red);border-color:var(--red)">删除这条</button>
            <button class="btn-ghost" data-close>取消</button>
            <button class="btn-solid" id="me-save">保存 (Ctrl+Enter)</button>
          </div>
        </div>
      </div>
    `);
    const ta = $("#me-text");
    const stat = $("#me-stat");
    const upd = () => {
      stat.textContent = `${ta.value.length} 字 · 约 ${estimateTokens(ta.value)} tokens`;
    };
    upd();
    ta.oninput = upd;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);

    const doSave = () => {
      if (!ta.value.trim()){ toast("内容不能为空", "err"); return; }
      if (chatEngine.editMessage(msgIdx, ta.value)){
        closeModal();
        // 锚定在被编辑的这条上：改上面的旧消息时视口不会跳到最底下
        renderChatHistory({ keepScroll: true, anchorIdx: msgIdx });
        updateTokenEst();
        toast("已保存", "ok");
      } else {
        toast("保存失败", "err");
      }
    };
    $("#me-save").onclick = doSave;
    ta.onkeydown = e => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)){ e.preventDefault(); doSave(); }
      if (e.key === "Escape") closeModal();
    };

    $("#me-del").onclick = () => {
      if (!confirm("删除这条消息？此操作不可撤销（建议先「另存为」备份）。")) return;
      if (chatEngine.deleteMessage(msgIdx)){
        closeModal();
        renderChatHistory({ keepScroll: true, anchorIdx: Math.max(0, msgIdx - 1) });
        updateTokenEst();
        toast("已删除", "ok");
      }
    };
  });
}

/** 给 assistant 消息渲染 swipe 切换器 + 分支按钮 + 朗读按钮 */
function renderMsgActions(msgDiv, msg, idx){
  const actionsEl = msgDiv.querySelector("[data-msg-actions]");
  if (!actionsEl) return;
  actionsEl.innerHTML = "";

  // 朗读按钮（所有 assistant 消息都有）
  const ttsBtn = document.createElement("button");
  ttsBtn.className = "msg-tts-btn";
  ttsBtn.title = "朗读这条消息";
  ttsBtn.textContent = "读";
  ttsBtn.onclick = async () => {
    const { speak, stop } = await import("../tts.js");
    if (ttsBtn.dataset.playing === "1"){
      stop();      // 复位交给下面 await 之后的 finally，避免图标闪回
      return;
    }
    ttsBtn.dataset.playing = "1";
    // 本机 Qwen 合成要先加载模型，点下去到出声可能有好几秒，先给个"合成中"
    ttsBtn.textContent = "…";
    ttsBtn.title = "正在合成…再点一下可停止";
    try {
      // speak 会 await 到真正播完（或被 stop 打断），所以图标能一直保持 ⏸
      await speak(msg.content, {
        onFirstAudio: () => {
          ttsBtn.textContent = "停";
          ttsBtn.title = "停止朗读";
        },
      });
    } finally {
      ttsBtn.dataset.playing = "0";
      ttsBtn.textContent = "读";
      ttsBtn.title = "朗读这条消息";
    }
  };
  actionsEl.appendChild(ttsBtn);

  // swipe 切换器：仅当这条消息有 swipes 时显示
  if (msg.swipes && msg.swipes.length > 1){
    const active = msg.activeSwipe ?? 0;
    const wrap = document.createElement("span");
    wrap.className = "swipe-switch";
    wrap.innerHTML = `
      <button class="swipe-btn swipe-prev" ${active === 0 ? "disabled" : ""} title="上一个版本">◀</button>
      <span class="swipe-pos">${active + 1}/${msg.swipes.length}</span>
      <button class="swipe-btn swipe-next" ${active >= msg.swipes.length - 1 ? "disabled" : ""} title="下一个版本">▶</button>
      <button class="swipe-btn swipe-compare" title="并排对比所有版本">≡</button>
    `;
    wrap.querySelector(".swipe-prev").onclick = () => {
      if (chatEngine.setActiveSwipe(idx, active - 1)){
        renderChatHistory({ keepScroll: true, anchorIdx: idx });
      }
    };
    wrap.querySelector(".swipe-next").onclick = () => {
      if (chatEngine.setActiveSwipe(idx, active + 1)){
        renderChatHistory({ keepScroll: true, anchorIdx: idx });
      }
    };
    wrap.querySelector(".swipe-compare").onclick = async () => {
      const { openSwipePreview } = await import("./swipePanel.js");
      openSwipePreview(idx);
    };
    actionsEl.appendChild(wrap);
  }

  // "分支"按钮：从这条消息处截断后续（只要不是最后一条）
  const curMsg = state.session.history[idx];
  const isLast = idx === state.session.history.length - 1;
  const dropped = state.session.history.length - idx - 1;

  if (!isLast){
    const branchBtn = document.createElement("button");
    branchBtn.className = "msg-branch-btn";
    branchBtn.title = "从这里分支：收起这条之后的所有对话，从此刻重新探索（12 秒内可撤销）";
    branchBtn.textContent = "⑂ 分支";
    branchBtn.onclick = () => {
      if (!confirm(`从这里分支？\n\n会收起这条消息之后的 ${dropped} 条对话，从此刻重新探索。\n收起的内容会存快照，12 秒内可以点「撤销」恢复。`)) return;
      const n = chatEngine.branchFrom(idx);
      if (!n){ toast("这条后面已经没有内容可收起", "err"); return; }
      renderChatHistory({ keepScroll: true, anchorIdx: idx });
      updateTokenEst();
      toastAction(`已从这里分支，收起 ${n} 条`, "撤销", () => {
        if (chatEngine.undoBranch()){
          renderChatHistory({ keepScroll: true, anchorIdx: idx });
          updateTokenEst();
          toast("已恢复", "ok");
        } else {
          toast("快照已失效，恢复不了", "err");
        }
      }, 12000);
    };
    actionsEl.appendChild(branchBtn);
  }

  // "重写这条"：中间那条回复写坏了，不必从末尾重生成、也不用分支丢掉后半段
  if (!isLast && curMsg && curMsg.role === "assistant" && !chatEngine.isImageMsg(curMsg)){
    const reBtn = document.createElement("button");
    reBtn.className = "msg-branch-btn";
    reBtn.title = "重写这一条回复：把这条和它后面的剧情一起收进快照，重新生成";
    reBtn.textContent = "↻ 重写这条";
    reBtn.onclick = async () => {
      if (!confirm(`重写这一条？\n\n${dropped > 0 ? `后面 ${dropped} 条会一起收进快照，` : ""}12 秒内可以撤销。`)) return;
      const log = $("#chat-log");
      const oldEl = log.querySelector(`[data-msg-idx="${idx}"]`);
      const { msgDiv, contentEl } = buildStreamingAssistantBubble();
      if (oldEl) oldEl.replaceWith(msgDiv); else log.appendChild(msgDiv);
      scrollToBottom();
      setGenerating(true);
      let failed = false;
      try {
        await chatEngine.regenerateAt(idx, {
          onChunk: (d, full, info) => {
            updateStreamingBubble(contentEl, full, info);
            scrollToBottom();
          },
          onStats: s => updateStreamStats(msgDiv, s),
          onError: () => { failed = true; },
        });
      } finally {
        renderChatHistory();
        updateTokenEst();
        setGenerating(false);
        if (failed) toast("重写失败，已恢复原回复", "err");
      }
    };
    actionsEl.appendChild(reBtn);
  }
}

/**
 * 消息底部的元信息行：生成统计 + 状态角标
 *
 * 数据来源按精度分三档（见 api.js buildStats）：
 *   llama.cpp → timings 真值，速度和 token 都准
 *   云服务商   → usage 里 token 准、速度自己算
 *   都没有     → 本地估算，前面加 ≈ 提示用户别当真
 */
function renderMsgMeta(div, msg){
  if (msg.role !== "assistant") return;
  const bubble = div.querySelector(".bubble");
  if (!bubble) return;

  const st = msg._meta?.stats;
  const parts = [];
  if (st){
    const mark = st.exact ? "" : "≈";
    if (st.promptTokens != null){
      parts.push(`↑ ${mark}${st.promptTokens} tok` +
        (st.prefillSpeed ? ` · ${st.prefillSpeed.toFixed(1)}/s` : ""));
    }
    if (st.completionTokens != null){
      parts.push(`↓ ${mark}${st.completionTokens} tok` +
        (st.genSpeed ? ` · ${st.genSpeed.toFixed(1)}/s` : ""));
    }
    if (st.elapsedMs) parts.push((st.elapsedMs / 1000).toFixed(1) + "s");
  }

  const badges = [];
  if (msg._stopped) badges.push("⏹ 已中断");
  if (msg.editedAt) badges.push("✎ 已编辑");

  if (!parts.length && !badges.length) return;

  const row = document.createElement("div");
  row.className = "msg-stats";
  if (parts.length){
    const s = document.createElement("span");
    s.className = "msg-stats-nums";
    s.textContent = parts.join("　");
    s.title = "↑ 提示词（输入） ↓ 生成（输出） · /s 为每秒 token 数";
    row.appendChild(s);
  }
  if (badges.length){
    const b = document.createElement("span");
    b.className = "msg-stats-badge";
    b.textContent = badges.join("　");
    row.appendChild(b);
  }
  bubble.appendChild(row);
}

/** 流式过程中刷新气泡头部的实时速度 */
function updateStreamStats(msgDiv, s){
  const el = msgDiv.querySelector(".stream-stats");
  if (!el || !s) return;
  const tok = s.completionTokens != null ? `${s.exact ? "" : "≈"}${s.completionTokens} tok` : "";
  const spd = s.genSpeed ? `${s.genSpeed.toFixed(1)} tok/s` : "";
  el.textContent = [tok, spd].filter(Boolean).join(" · ");
}

/* ============== 插图消息 ==============
 * 插图是聊天内容的一部分，必须能存能回看。以前只 appendChild 到 DOM，
 * 换个对话再回来就没了（Blob 还躺在 IndexedDB 里，成了没人引用的孤儿）。
 */
function buildImageMsgDom(log, msg, idx){
  const im = msg._image || {};
  const collapsed = !!im.collapsed;
  const div = document.createElement("div");
  div.className = "chat-msg assistant gen-image" + (collapsed ? " is-folded" : "");
  div.dataset.msgIdx = idx;
  div.innerHTML = `
    <div class="avatar" style="background:#2a2f36" title="AI 插图">🎨</div>
    <div class="bubble">
      <div class="name-row">
        <span class="name">🎨 AI 插图</span>
        <span class="msg-actions">
          <button class="msg-del-img" title="删除这张插图（图片文件会一起回收）">✕</button>
        </span>
      </div>
      <div class="content"><div class="gen-image-loading">读取图片…</div></div>
      <div class="gen-image-actions">
        <button class="btn-ghost btn-sm" data-act="fold">${collapsed ? "展开" : "收起"}</button>
        <button class="btn-ghost btn-sm" data-act="bg">设为背景</button>
        <button class="btn-ghost btn-sm" data-act="avatar">设为立绘</button>
        <button class="btn-ghost btn-sm" data-act="dl">下载</button>
        <button class="btn-ghost btn-sm" data-act="copy">复制提示词</button>
      </div>
      <div class="gen-image-spec" hidden></div>
    </div>`;

  const content = div.querySelector(".content");
  getAvatarUrl(im.avatarId).then(url => {
    if (!url){
      content.innerHTML =
        `<div class="gen-image-missing">图片文件已被清理（换过浏览器或做过存储清理）。` +
        `可以用下面的「复制提示词」再画一张。</div>`;
      return;
    }
    const src = esc(url);
    const aid = esc(im.avatarId || "");
    if (collapsed){
      // 折叠态：一条 40px 高的横条，左边留一小块缩略图当作"是这张"的凭据
      content.innerHTML =
        `<button class="gen-image-fold" type="button" title="点击展开这张插图">
           <img src="${src}" alt="" class="gen-image-fold-thumb">
           <span class="gen-image-fold-txt">
             <b>已折叠</b>
             <em>点这里展开整张图</em>
           </span>
           <span class="gen-image-fold-caret">▾</span>
         </button>`;
      return;
    }
    content.innerHTML =
      `<img src="${src}" alt="AI 生成的插图" class="gen-image-thumb" data-avatar-id="${aid}">`;
  });

  const specEl = div.querySelector(".gen-image-spec");
  if (im.spec?.positive){
    specEl.hidden = false;
    specEl.textContent = `提示词：${im.spec.positive}`;
    specEl.title = im.spec.positive;
  }

  div.querySelector(".msg-del-img").onclick = async () => {
    if (!confirm("删除这张插图？图片文件也会一起回收。")) return;
    await chatEngine.deleteImageMessage(idx);
    renderChatHistory({ keepScroll: true, anchorIdx: Math.max(0, Math.min(idx, state.session.history.length - 1)) });
  };

  bindImageActions(div, im, idx);

  // 点折叠条 → 展开；点图 → 放大（缩略图有上限，看不清脸）
  content.addEventListener("click", (e) => {
    if (e.target.closest(".gen-image-fold")){
      if (chatEngine.setImageCollapsed(idx, false)){
        renderChatHistory({ keepScroll: true, anchorIdx: idx });
      }
      return;
    }
    const img = e.target.closest(".gen-image-thumb");
    if (!img) return;
    const box = document.createElement("div");
    box.className = "img-lightbox";
    box.innerHTML = `<img src="${img.src}" alt="">`;
    box.onclick = () => box.remove();
    document.body.appendChild(box);
  });

  // 点提示词整段复制
  if (im.spec?.positive){
    specEl.onclick = async () => {
      try { await navigator.clipboard.writeText(im.spec.positive); toast("提示词已复制", "ok"); }
      catch { toast("复制失败：浏览器拒绝了剪贴板权限", "err"); }
    };
  }

  log.appendChild(div);
}

/** 插图上的操作：展开/收起 / 设为背景 / 设为立绘 / 下载 / 复制提示词 */
function bindImageActions(root, im, idx){
  root.querySelectorAll(".gen-image-actions button").forEach(btn => {
    btn.onclick = async () => {
      const act = btn.dataset.act;
      const aid = im.avatarId;

      if (act === "fold"){
        const nowCollapsed = !!im.collapsed;
        if (chatEngine.setImageCollapsed(idx, !nowCollapsed)){
          renderChatHistory({ keepScroll: true, anchorIdx: idx });
        }
        return;
      }

      if (act === "dl"){
        const url = aid ? await getAvatarUrl(aid) : null;
        if (!url){ toast("图片数据无效", "err"); return; }
        const a = document.createElement("a");
        a.href = url;
        a.download = `airp-插图-${Date.now()}.png`;
        a.click();
        return;
      }
      if (act === "copy"){
        const p = im.spec?.positive || "";
        if (!p){ toast("这张图没有留下提示词", "err"); return; }
        try { await navigator.clipboard.writeText(p); toast("提示词已复制", "ok"); }
        catch { toast("复制失败：浏览器拒绝了剪贴板权限", "err"); }
        return;
      }
      if (!aid){ toast("图片数据无效", "err"); return; }

      const { loadCard: load, saveCard } = await import("../store.js");
      const card = load(state.session.cardId);
      if (!card){ toast("卡片不存在", "err"); return; }

      if (act === "bg"){
        card.data = card.data || {};
        card.data.extensions = card.data.extensions || {};
        card.data.extensions.chatBg = card.data.extensions.chatBg || { opacity: 0.3, blur: 0 };
        card.data.extensions.chatBg.avatarId = aid;
        saveCard(card);
        const { refreshChatBg } = await import("./bgPanel.js");
        refreshChatBg(card);
        toast("已设为背景", "ok");
      } else if (act === "avatar"){
        card.avatarId = aid;
        saveCard(card);
        const ap = await import("./avatarPanel.js");
        ap.renderAvatarPanel();
        renderChatHistory({ keepScroll: true });
        toast("已设为立绘", "ok");
      }
    };
  });
}

/**
 * 历史消息里的思考过程：折叠面板。
 * 默认收起，只留一行「🧠 思考过程 · N 字」，点开才是完整推理。
 * 关键点：这是**跟着消息存下来的**（msg._reasoning），刷新/切卡回来都还在，
 * 不会再出现"思考完就蒸发了"。
 */
function renderReasoningBlock(bubble, contentEl, reasoning){
  const text = String(reasoning || "").trim();
  if (!text) return;
  const det = document.createElement("details");
  det.className = "msg-think saved";
  det.innerHTML =
    `<summary><span class="mt-icon">🧠</span><span class="mt-label">思考过程</span>` +
    `<span class="mt-meta">${text.length} 字</span><span class="mt-hint">点击展开</span></summary>` +
    `<pre class="mt-body"></pre>`;
  det.querySelector(".mt-body").textContent = text;
  if (contentEl) bubble.insertBefore(det, contentEl);
  else bubble.appendChild(det);
}

/** 失败回合卡片：说明原因 + 重试按钮（问题本身留在上面，不会消失） */
function renderFailedCard(div, msg, idx){
  const contentEl = div.querySelector(".content");
  const bubble = div.querySelector(".bubble");
  if (!contentEl) return;
  const thinkingOnly = msg._errorCode === "THINKING_ONLY";
  contentEl.innerHTML = "";
  const box = document.createElement("div");
  box.className = "msg-failed";
  box.innerHTML = `
    <div class="mf-head">${thinkingOnly ? "🧠 思考完成了，但正文是空的" : "⚠ 这一轮没生成成功"}</div>
    <div class="mf-err"></div>
    <div class="mf-hint">${thinkingOnly
      ? "思考内容已经保留下方，没有丢。可以点「重试」，或把「预设 → 单次最大输出」调大（思考 token 也算在里面），也可以在 API 设置里把思考模式关掉。"
      : "你发的问题还在上面，点「重试」原地重发，不用重新打字。"}</div>
    <button type="button" class="btn-solid btn-sm mf-retry">⟳ 重试这一轮</button>
  `;
  box.querySelector(".mf-err").textContent = msg._error || "未知错误";
  box.querySelector(".mf-retry").onclick = () => startRetry(idx);
  contentEl.appendChild(box);
  // 思考内容照常挂出来（这正是之前被丢掉的那段）
  renderReasoningBlock(bubble, contentEl, msg._reasoning);
}

/** 点「重试」：把失败气泡原地换成流式占位，重跑这一轮 */
async function startRetry(idx){
  const cardId = state.session.cardId;
  if (!cardId) return;
  const log = $("#chat-log");
  const oldEl = log.querySelector(`[data-msg-idx="${idx}"]`);
  const { msgDiv, contentEl } = buildStreamingAssistantBubble();
  if (oldEl) oldEl.replaceWith(msgDiv); else log.appendChild(msgDiv);
  scrollToBottom();
  setGenerating(true);
  let failed = false;
  try {
    await chatEngine.retryFailed({
      onChunk: (d, full, info) => {
        updateStreamingBubble(contentEl, full, info);
        scrollToBottom();
      },
      onStats: s => updateStreamStats(msgDiv, s),
      onError: () => { failed = true; },
    });
  } finally {
    renderChatHistory();
    updateTokenEst();
    setGenerating(false);
    if (failed) toast("重试仍然失败，原因已写在气泡里", "err");
  }
}

/** 添加单条消息 DOM（用于历史回放/初始渲染） */
function appendMsgDom(log, msg, idx){
  if (msg && msg._image){ buildImageMsgDom(log, msg, idx); return; }
  const card = loadCard(state.session.cardId);
  const charName = card?.data?.name || "AI";
  // 显示用户名：卡片级 persona > 全局 persona > "你"
  const userName = getEffectiveUserPersona(state.session.cardId).name || "你";
  const div = document.createElement("div");
  div.className = "chat-msg " + (msg.role === "user" ? "user" : msg.role === "assistant" ? "assistant" : "system");
  div.dataset.msgIdx = idx;
  if (msg.editedAt) div.dataset.edited = "1";

  const speakerName = msg.role === "user" ? userName : msg.role === "assistant" ? charName : "系统";
  const color = avatarColor(speakerName);
  const firstChar = speakerName.slice(0, 1);

  div.innerHTML = `
    <div class="avatar" style="background:${color}" title="${esc(speakerName)}">${esc(firstChar)}</div>
    <div class="bubble">
      <div class="name-row">
        <span class="name">${esc(speakerName)}</span>
        <span class="msg-actions">
          <button class="msg-edit-btn" title="编辑这条消息">✎</button>
          ${msg.role === "assistant" ? `<span data-msg-actions></span>` : ""}
        </span>
      </div>
      <div class="content"></div>
    </div>
  `;

  const contentEl = div.querySelector(".content");

  // 卡片正文里的 {{user}} / {{char}} 在气泡里要换成人名。
  // 存的是原文（换 persona 后能跟着变），但显示必须是替换后的 ——
  // 否则开场白里那句「{{user}}（26岁）住院」会原样露在界面上。
  const bodyText = /\{\{/.test(msg.content || "")
    ? replacePlaceholders(msg.content, { user: userName, char: charName })
    : msg.content;

  // 编辑按钮（所有角色通用）
  const editBtn = div.querySelector(".msg-edit-btn");
  if (editBtn) editBtn.onclick = () => openEditModal(idx);

  // 渲染内容（markdown）+ 选项按钮
  if (msg._failed){
    // 失败占位：正文必为空，走专用卡片，不能当普通空回复渲染
    renderFailedCard(div, msg, idx);
  } else if (msg.role === "assistant"){
    // 引用只在"整段正文"上才有意义：attachOptionButtons 会把结尾选项切掉，
    // 切完之后原始码点索引就对不齐了，所以那条路不传 cites。
    const cites = msg._meta?.stats?.citations;
    const hasOptions = attachOptionButtons(div, bodyText);
    if (!hasOptions){
      renderContentMarkdown(contentEl, bodyText, cites);
    }
    // 思考过程挂在正文上方（折叠态只是一行小字，不喧宾夺主）
    renderReasoningBlock(div.querySelector(".bubble"), contentEl, msg._reasoning);
    // 渲染 swipe 切换器 + 分支按钮
    renderMsgActions(div, msg, idx);
  } else {
    renderContentMarkdown(contentEl, bodyText);
  }

  renderMsgMeta(div, msg);

  // 加载头像：角色用卡片立绘，用户用「我的头像」（user persona）
  // 没有图就保留首字色块 —— 以前这里只处理 assistant，所以用户永远是个字
  let avatarId = null;
  if (msg.role === "assistant"){
    // 情绪立绘：同一份素材同时喂「小头像」和「右侧大立绘」，
    // 所以表情换了，两处一定一起换（不会出现头像变了立绘没变）
    const picked = pickSprite(card, bodyText, card?.avatarId || null);
    avatarId = picked.avatarId;
    if (picked.emotion) div.dataset.emotion = picked.emotion;
  } else if (msg.role === "user"){
    avatarId = getEffectiveUserPersona(state.session.cardId).avatarId || null;
  }
  if (avatarId){
    getAvatarUrl(avatarId).then(url => {
      if (url){
        const av = div.querySelector(".avatar");
        if (av){
          av.innerHTML = `<img src="${url}" alt="">`;
          av.style.background = "transparent";
          av.onclick = msg.role === "assistant" ? () => switchRightTab("avatar") : null;
        }
      }
    });
  }
  log.appendChild(div);
}

/** 切换右栏 tab */
function switchRightTab(tab){
  state.ui.rightTab = tab;
  $$(".right-tab").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".right-pane").forEach(p => p.classList.toggle("active", p.id === "pane-" + tab));
  document.dispatchEvent(new CustomEvent("airp:right-tab-changed", { detail: { tab } }));
}

/** 滚动到底部 */
function scrollToBottom(){
  const log = $("#chat-log");
  if (log) log.scrollTop = log.scrollHeight;
}

/** 更新 token/上下文圆圈（含当前输出语言，方便一眼确认语言锁定是否生效） */
function updateTokenEst(){
  const est = chatEngine.estimateCurrentPromptTokens();
  let langTag = "";
  try {
    const card = loadCard(state.session.cardId);
    if (card){
      langTag = "输出 " + langLabel(resolveTargetLang(getActivePreset(), card));
    }
  } catch {}
  updateCtxMeter(est, langTag);
  maybeWarnCtxFull();
}

/** 供外部调用（改完 API 配置 / 换模型后立刻刷新圆圈数字） */
export function refreshTokenEst(){ updateTokenEst(); }

/** 构造一个流式 assistant 占位气泡，返回 { msgDiv, contentEl } */
function buildStreamingAssistantBubble(){
  const card = loadCard(state.session.cardId);
  const charName = card?.data?.name || "AI";
  const color = avatarColor(charName);
  const firstChar = charName.slice(0, 1);
  const div = document.createElement("div");
  div.className = "chat-msg assistant";
  div.innerHTML = `
    <div class="avatar" style="background:${color}">${esc(firstChar)}</div>
    <div class="bubble">
      <div class="name-row">
        <span class="name">${esc(charName)}</span>
        <span class="stream-stats"></span>
      </div>
      <div class="content"><span class="typing-cursor"></span></div>
    </div>
  `;
  if (card?.avatarId){
    getAvatarUrl(card.avatarId).then(url => {
      if (url){
        const av = div.querySelector(".avatar");
        if (av){
          av.innerHTML = `<img src="${url}" alt="">`;
          av.style.background = "transparent";
          av.onclick = () => switchRightTab("avatar");
        }
      }
    });
  }
  return { msgDiv: div, contentEl: div.querySelector(".content") };
}

/**
 * 流式渲染时只展示纯文本（避免每次 chunk 都跑 markdown 影响性能/闪烁），
 * onDone 时才用 markdown + 选项按钮重渲染一次。
 *
 * 第三个参数 info 携带 reasoning：
 *   llama.cpp 开了 --reasoning-format deepseek、DeepSeek-R1、QwQ、
 *   DeepSeek V4 这类思考模型会先吐一大段 reasoning_content 再吐正文。
 *   以前这里只显示「思考中… N 字」的一行提示，正文一出现就把整段推理扔掉；
 *   现在改成可折叠的思考面板：边想边展开，正文开始后自动收起但**不丢**，
 *   生成结束会跟着消息一起存进历史（见 renderReasoningBlock）。
 */
function ensureStreamNodes(contentEl){
  let think = contentEl.querySelector(".msg-think");
  let text = contentEl.querySelector(".stream-text");
  if (!think || !text){
    contentEl.innerHTML = "";
    think = document.createElement("details");
    think.className = "msg-think live";
    think.innerHTML =
      `<summary><span class="mt-icon">🧠</span><span class="mt-label">思考过程</span>` +
      `<span class="mt-meta"></span></summary><pre class="mt-body"></pre>`;
    // 用户亲手点过摘要条之后，就别再自动展开/收起了（边想边刷屏会很烦）
    think.querySelector("summary").addEventListener("click", () => {
      think.dataset.touched = "1";
    });
    text = document.createElement("span");
    text.className = "stream-text";
    contentEl.append(think, text);
  }
  return { think, text };
}

function updateStreamingBubble(contentEl, fullText, info){
  const { think, text } = ensureStreamNodes(contentEl);
  const reasoning = String(info?.reasoning || "");

  // 有思考就挂面板：还在想 → 自动展开；正文开始后只自动收起一次，之后尊重用户手动切换
  think.hidden = !reasoning;
  if (reasoning){
    think.querySelector(".mt-meta").textContent = `${reasoning.length} 字`;
    think.querySelector(".mt-body").textContent = reasoning;
    if (!fullText && !think.dataset.touched) think.open = true;
    if (fullText && !think.dataset.autoclosed){
      think.dataset.autoclosed = "1";
      think.open = false;
    }
  }

  text.textContent = fullText;
  if (!fullText){
    const wait = document.createElement("span");
    wait.className = "stream-waiting";
    // 联网时"正在搜索…"比"等待模型响应…"信息量大得多：模型此刻确实在工作，
    // 只是活干在服务端，本地一个 token 都还没收到。
    const status = String(info?.status || "");
    wait.textContent = status || (reasoning ? "正文还没开始输出…" : "等待模型响应…");
    text.appendChild(wait);
  } else {
    const cursor = document.createElement("span");
    cursor.className = "typing-cursor";
    text.appendChild(cursor);
  }
}

/** 切换输入区按钮态：生成中显示「停止」，否则显示「发送」 */
export function setGenerating(on){
  const send = $("#btn-send");
  const stop = $("#btn-stop");
  if (send) send.style.display = on ? "none" : "";
  if (stop) stop.style.display = on ? "" : "none";
}

/**
 * 发送消息
 *
 * 渲染原则（这次重写才统一起来）：
 *   流式气泡只是"临时占位"，生成一结束（成功 / 失败 / 中断）就整体重绘。
 *   以前是"成功就 finalize、失败就留着占位"，两条路不一致，导致新消息没有操作按钮、
 *   旧气泡删不掉之类的毛病。重绘一次 DOM 只有几十毫秒，没必要为省这点开销牺牲一致性。
 */
async function doSend(){
  const input = $("#chat-input");
  const btn = $("#btn-send");
  const text = input.value.trim();
  if (!text) return;
  if (!hasApi()){
    toast("请先在顶栏配置 API", "err");
    return;
  }

  input.value = "";
  btn.disabled = true;
  setGenerating(true);

  // 立刻渲染 user 消息
  const log = $("#chat-log");
  const userMsg = { role: "user", content: text, ts: Date.now() };
  appendMsgDom(log, userMsg, state.session.history.length);
  scrollToBottom();

  // 创建 assistant 占位气泡
  const { msgDiv, contentEl } = buildStreamingAssistantBubble();
  log.appendChild(msgDiv);
  scrollToBottom();

  let failed = false;
  try {
    await chatEngine.send(text, {
      onChunk: (d, full, info) => {
        updateStreamingBubble(contentEl, full, info);
        scrollToBottom();
      },
      onStats: s => updateStreamStats(msgDiv, s),
      onLoreUpdate: () => {
        document.dispatchEvent(new CustomEvent("airp:lore-updated"));
      },
      onDone: () => {
        const finalText = state.session.history[state.session.history.length - 1]?.content || "";
        updateTokenEst();
        // 自动朗读（如果开启）
        import("../tts.js").then(m => {
          const cfg = m.loadTtsCfg();
          if (cfg.autoRead) m.speak(finalText);
        }).catch(() => {});
      },
      onError: () => { failed = true; },
    });
  } finally {
    renderChatHistory();
    updateTokenEst();
    btn.disabled = false;
    setGenerating(false);
    input.focus();
    if (failed){
      // 失败时引擎会把刚 push 的 user 弹掉，正文也就跟着从界面消失。
      // 把原文放回输入框，用户按一下回车就能重发，不用重新打字。
      input.value = text;
      toast("生成失败，原文已放回输入框，可直接重发", "err");
    }
  }
}

/** 绑定中栏 */
export function bindChatView(){
  const input = $("#chat-input");
  const btn = $("#btn-send");

  btn.onclick = doSend;

  // 撤销分支/重写后（由 toastAction 触发），把视图同步回快照状态
  document.addEventListener("airp:history-restored", () => {
    renderChatHistory({ keepScroll: true });
    updateTokenEst();
  });

  // 停止生成
  const stopBtn = $("#btn-stop");
  if (stopBtn) stopBtn.onclick = () => {
    chatEngine.stopGeneration();
    toast("正在停止…", "ok");
  };

  input.onkeydown = e => {
    if (e.key === "Enter" && !e.shiftKey){
      e.preventDefault();
      doSend();
    }
  };

  // 工具栏
  $("#btn-rewind").onclick = () => {
    chatEngine.rewind();
    renderChatHistory();
    updateTokenEst();
  };
  $("#btn-regen").onclick = async () => {
    const btn = $("#btn-regen");
    btn.disabled = true;
    setGenerating(true);

    // 关键修复：不再"先整体重绘、再往末尾叠一个临时气泡"。
    // 那正是"旧回复留在页面、新回复追加在下面、变成两个独立气泡"的根源 ——
    // 因为重绘时旧 assistant 还在 history 里，而临时气泡又追加到了它后面。
    // 现在直接把旧气泡原地换成临时气泡，视觉上就是"同一条消息在重新生成"。
    const log = $("#chat-log");
    const lastIdx = state.session.history.length - 1;
    const oldEl = log.querySelector(`[data-msg-idx="${lastIdx}"]`);
    const { msgDiv, contentEl } = buildStreamingAssistantBubble();
    if (oldEl && oldEl.classList.contains("assistant")) oldEl.replaceWith(msgDiv);
    else log.appendChild(msgDiv);
    scrollToBottom();

    let failed = false;
    try {
      await chatEngine.regenerate({
        onChunk: (d, full, info) => {
          updateStreamingBubble(contentEl, full, info);
          scrollToBottom();
        },
        onStats: s => updateStreamStats(msgDiv, s),
        onError: () => { failed = true; },
      });
    } finally {
      // 成功 → 重绘出带 ◀ 2/2 ▶ 的新版本；失败/中断 → 引擎已回滚，重绘即恢复原回复
      renderChatHistory();
      updateTokenEst();
      btn.disabled = false;
      setGenerating(false);
      if (failed) toast("重生成失败，已恢复原回复", "err");
    }
  };
  $("#btn-clear-chat").onclick = async () => {
    const cardId = state.session.cardId;
    if (!cardId){ toast("请先选择一张卡片", "err"); return; }
    const card = loadCard(cardId);
    const list = chatEngine.listGreetings(card);
    const { openModal, closeModal } = await import("./modal.js");
    // 预览片段也要替换占位符，否则下拉里显示 "…{{user}}（26岁）…"
    const pvVars = {
      user: getEffectiveUserPersona(cardId).name || "你",
      char: card?.data?.name || "角色",
    };
    const opts = list.map((g, i) =>
      `<option value="${i}" ${i === 0 ? "selected" : ""}>${esc(g.label)} · ${esc(replacePlaceholders(g.content, pvVars).replace(/\s+/g, " ").slice(0, 26))}…</option>`
    ).join("");
    // 以前这里直接 confirm 然后 history=[]，结果开场白也没了、页面全空白 ——
    // 和 SillyTavern 的「新聊天」不是一回事。现在默认保留一条开场白，
    // 想彻底清空要显式点「彻底清空」。
    openModal(`
      <div class="modal-mask">
        <div class="modal">
          <button class="modal-close" data-close>×</button>
          <h3>开始新对话</h3>
          <p class="tip" style="margin-top:0">
            当前卡的 ${state.session.history.length} 条记录会被清除（AI 摘要一并清除），然后从开场白重新开始。
            想留个后路就先「⇓ 另存为」。
          </p>
          ${list.length
            ? `<div class="form-row" style="margin-top:12px"><label>用哪条开场白</label><select id="newchat-greet">${opts}</select></div>`
            : `<p class="tip">这张卡没有开场白，新对话会是空白。</p>`}
          <div class="modal-btns">
            <button class="btn-ghost" id="newchat-empty" style="color:var(--red,#e63946)">彻底清空</button>
            <button class="btn-ghost" data-close>取消</button>
            <button class="btn-solid" id="newchat-go">开始新对话</button>
          </div>
        </div>
      </div>
    `);
    $("#newchat-go").onclick = () => {
      const i = list.length ? Number($("#newchat-greet").value) : -1;
      chatEngine.startNewChat({ greetingIndex: list[i]?.idx ?? -1 });
      closeModal();
      renderChatHistory();
      updateTokenEst();
    };
    $("#newchat-empty").onclick = () => {
      chatEngine.startNewChat({ keepGreeting: false });
      closeModal();
      renderChatHistory();
      updateTokenEst();
    };
  };

  // 帮我回一条
  const suggestBtn = $("#btn-suggest-reply");
  if (suggestBtn){
    suggestBtn.onclick = async () => {
      if (!hasApi()){
        toast("请先配置 API", "err");
        return;
      }
      const input = $("#chat-input");
      const oldPlaceholder = input.placeholder;
      suggestBtn.disabled = true;
      input.value = "";
      input.placeholder = "AI 草拟中…";
      setGenerating(true);
      await chatEngine.suggestReply({
        onChunk: (d, full, info) => {
          input.value = full;
          input.placeholder = (!full && info?.reasoning)
            ? `AI 思考中… ${info.reasoning.length} 字`
            : oldPlaceholder;
          input.scrollTop = input.scrollHeight;
        },
        onDone: full => {
          input.value = full;
          input.placeholder = oldPlaceholder;
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
          toast("已填入候选回复，可编辑后发送", "ok");
        },
        onError: () => {
          input.placeholder = oldPlaceholder;
        },
        onFinally: () => {
          suggestBtn.disabled = false;
          setGenerating(false);
        },
      });
    };
  }

  // 生成插图
  const genImgBtn = $("#btn-gen-image");
  if (genImgBtn){

    /** 失败提示：多行的（跨域/未启动）走弹窗，单行走 toast —— toast 显示不下换行 */
    const showGenError = async (msg) => {
      if (msg.includes("\n")){
        const { openModal } = await import("./modal.js");
        openModal(`
          <div class="modal-mask">
            <div class="modal">
              <button class="modal-close" data-close>×</button>
              <h3>生图失败</h3>
              <pre style="white-space:pre-wrap;font-size:12.5px;line-height:1.7;color:var(--ink-dim);font-family:inherit">${esc(msg)}</pre>
              <div class="modal-btns"><button class="btn-solid" data-close>知道了</button></div>
            </div>
          </div>
        `);
      } else {
        toast("生成失败: " + msg, "err");
      }
    };

    /** 真正提交。审阅弹窗和「直接生成」都汇到这一处，避免两套错误处理 */
    const runGenerate = async (prepared, edited) => {
      const m = await import("../imageGen.js");
      genImgBtn.disabled = true;
      genImgBtn.textContent = "🎨 生成中…";
      try {
        const res = await m.submitSceneImage(prepared, {
          edited: !!edited,
          onProgress: (p) => {
            // ComfyUI 排队/采样期间轮询，给出已等待秒数，避免"看起来卡死"
            genImgBtn.textContent = `🎨 生成中 ${p.elapsed}s`;
          },
        });
        // 写进聊天历史，而不是只塞进 DOM。以前只 appendChild，
        // 所以换个对话再回来图就"消失"了 —— 其实 Blob 一直在 IndexedDB 里。
        // 折叠与否只看设置：新图按设置落座，之后用户手动展开/收起会记在自己身上。
        const idx = chatEngine.appendImageMessage({
          avatarId: res.avatarId,
          spec: res.spec || null,
          createdAt: Date.now(),
          collapsed: m.loadImageCfg().imgCollapse !== "off",
        });
        renderChatHistory({ keepScroll: true, anchorIdx: idx });
        const lastEl = $(`#chat-log [data-msg-idx="${idx}"]`);
        if (lastEl) lastEl.scrollIntoView({ block: "end", behavior: "smooth" });
        toast(
          m.loadImageCfg().imgCollapse !== "off" ? "插图已生成（已折叠，点一下展开）" : "插图已生成",
          "ok"
        );
      } catch (e){
        await showGenError(String(e.message || e));
      } finally {
        genImgBtn.disabled = false;
        genImgBtn.innerHTML = "🎨 生成插图";
      }
    };

    /** 提示词审阅弹窗：改完再点「发送生成」 */
    const askImageSpec = async (prepared) => {
      const { openModal, closeModal } = await import("./modal.js");
      const SHOT_LABEL = { full: "全身", cowboy: "七分身", upper: "半身", close: "特写" };
      const meta = [
        prepared.provider || "未配置",
        SHOT_LABEL[prepared.shot] || "",
        prepared.size || "",
        prepared.steps ? prepared.steps + " 步" : "",
        prepared.promptMode === "llm" ? "AI 提炼" : "本地拼接",
      ].filter(Boolean).join(" · ");
      const warnHtml = (prepared.warnings || []).length
        ? `<div class="tip" style="font-size:11.5px;color:var(--gold);line-height:1.7">⚠ ${prepared.warnings.map(esc).join("<br>⚠ ")}</div>`
        : "";
      openModal(`
        <div class="modal-mask">
          <div class="modal">
            <button class="modal-close" data-close>×</button>
            <h3>生图提示词</h3>
            <div class="form-row">
              <label>正面提示词（可改）</label>
              <textarea id="img-spec-pos" rows="7" class="img-spec-area" spellcheck="false"></textarea>
              <div class="img-spec-len" id="img-spec-len"></div>
            </div>
            <div class="form-row">
              <label>负面提示词</label>
              <textarea id="img-spec-neg" rows="3" class="img-spec-area" spellcheck="false"></textarea>
              ${prepared.negativeUsable === false
                ? `<div class="img-spec-len" style="color:var(--gold)">
                     这张工作流的负面提示词没有接线（cfg=1 的图，负面是 ConditioningZeroOut 派生的），
                     填了不会生效 —— 想压掉什么，请写进上面的正面提示词。
                   </div>`
                : ""}
            </div>
            ${warnHtml}
            <div class="tip">${esc(meta)}　点「发送生成」才真正出图，取消则不消耗显卡时间。</div>
            <div class="modal-btns">
              <button class="btn-ghost" id="img-spec-copy">复制</button>
              <button class="btn-ghost" id="img-spec-cancel">取消</button>
              <button class="btn-solid" id="img-spec-go">发送生成</button>
            </div>
          </div>
        </div>
      `);
      const pos = $("#img-spec-pos");
      const neg = $("#img-spec-neg");
      // 用 value 赋值而不是拼进 HTML：提示词里常有引号/尖括号，拼 HTML 会被转义坏掉
      pos.value = prepared.positive || "";
      neg.value = prepared.negative || "";

      // SD 系 CLIP 只读前 77 个 token —— 后面的词写了也白写。
      // 实时报一下字数，改起来才有依据（以前完全看不到"预算"）。
      const lenTip = $("#img-spec-len");
      const refreshLen = () => {
        if (!lenTip) return;
        const words = pos.value.split(/[,\n]+/).map(s => s.trim()).filter(Boolean).length;
        const cjk = (pos.value.match(/[\u3400-\u9fff]/g) || []).length;
        const over = words > 75;
        lenTip.innerHTML = `约 <b>${words}</b> 个 tag` +
          (over ? `　<span style="color:var(--gold)">SD 系模型只读前 ~75 个英文 tag，超出的会被丢掉</span>` : "") +
          (cjk ? `　<span style="color:var(--ink-faint)">其中 ${cjk} 个汉字（SD 系读不懂，qwen-image / z-image 能读）</span>` : "");
      };
      pos.addEventListener("input", refreshLen);
      refreshLen();
      $("#img-spec-copy").onclick = () => {
        const done = () => toast("已复制正面提示词", "ok");
        const fail = () => toast("复制失败，手动选中即可", "err");
        if (navigator.clipboard && navigator.clipboard.writeText){
          navigator.clipboard.writeText(pos.value).then(done, fail);
        } else {
          pos.select();
          try { document.execCommand("copy"); done(); } catch { fail(); }
        }
      };
      $("#img-spec-cancel").onclick = () => closeModal();
      $("#img-spec-go").onclick = () => {
        const next = { ...prepared, positive: pos.value, negative: neg.value };
        const edited = pos.value.trim() !== String(prepared.positive || "").trim();
        closeModal();
        runGenerate(next, edited);
      };
      pos.focus();
      pos.setSelectionRange(pos.value.length, pos.value.length);
    };

    genImgBtn.onclick = async () => {
      if (!state.session.cardId){ toast("请先选择一张卡片", "err"); return; }
      if (state.session.history.length === 0){ toast("当前没有对话，无法生成插图", "err"); return; }
      const m = await import("../imageGen.js");
      const cfg = m.loadImageCfg();
      if (!cfg.provider){ toast("请先在设置菜单中配置生图 API", "err"); return; }

      genImgBtn.disabled = true;
      genImgBtn.textContent = "🎨 准备提示词…";
      try {
        const prepared = await m.prepareSceneImage();
        genImgBtn.disabled = false;
        genImgBtn.innerHTML = "🎨 生成插图";
        if (cfg.imgReview === "auto") await runGenerate(prepared, false);
        else askImageSpec(prepared);
      } catch (e){
        genImgBtn.disabled = false;
        genImgBtn.innerHTML = "🎨 生成插图";
        await showGenError(String(e.message || e));
      }
    };
  }

  // 另存为
  const saveAsBtn = $("#btn-save-as");
  if (saveAsBtn){
    saveAsBtn.onclick = async () => {
      if (!state.session.cardId){ toast("请先选择一张卡片", "err"); return; }
      if (state.session.history.length === 0){ toast("当前没有对话", "err"); return; }
      const { openModal, closeModal } = await import("./modal.js");
      openModal(`
        <div class="modal-mask">
          <div class="modal">
            <button class="modal-close" data-close>×</button>
            <h3>另存为对话</h3>
            <div class="form-row">
              <label>选择导出格式</label>
              <div style="display:flex;flex-direction:column;gap:8px">
                <button class="btn-ghost" id="save-as-txt" style="text-align:left;padding:12px">
                  <b>📄 可读文本 (.txt)</b><br>
                  <span style="font-size:12px;color:var(--ink-faint)">对话脚本格式，适合阅读和分享</span>
                </button>
                <button class="btn-ghost" id="save-as-json" style="text-align:left;padding:12px">
                  <b>📦 完整数据 (.json)</b><br>
                  <span style="font-size:12px;color:var(--ink-faint)">含卡片元信息和消息时间戳，适合备份/分析</span>
                </button>
              </div>
            </div>
            <div class="modal-btns">
              <button class="btn-ghost" data-close>取消</button>
            </div>
          </div>
        </div>
      `);
      setTimeout(() => {
        const txtBtn = document.querySelector("#save-as-txt");
        const jsonBtn = document.querySelector("#save-as-json");
        if (txtBtn) txtBtn.onclick = async () => {
          const m = await import("../chatArchive.js");
          m.saveAsTranscript(state.session.cardId, "txt");
          closeModal();
        };
        if (jsonBtn) jsonBtn.onclick = async () => {
          const m = await import("../chatArchive.js");
          m.saveAsTranscript(state.session.cardId, "json");
          closeModal();
        };
      }, 0);
    };
  }

  // 监听卡片切换
  document.addEventListener("airp:card-changed", e => {
    const cardId = e.detail.cardId;
    chatEngine.loadSessionHistory(cardId);
    renderChatHistory();
    updateTokenEst();
    // 同步刷新快捷回复条和背景
    import("./qrPanel.js").then(m => m.renderQuickRepliesBar());
    import("./bgPanel.js").then(m => m.refreshChatBg());
  });
}
