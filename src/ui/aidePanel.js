// ui/aidePanel.js - AI 助手侧边栏（梨园·独立于主对话的小助手）
// 用途：问设定、查资料、求建议，以及**通过动作协议直接改工具**（写入动作需用户点确认）。
// 它独立于主对话历史，但能看到当前卡片、世界书命中、最近剧情，以及"当前完整 prompt"。
import { $, esc, toast } from "../utils.js";
import { state, loadCard, hasApi } from "../store.js";
import { callLLM } from "../api.js";
import { getActivePreset } from "../presetManager.js";
import { renderMarkdown } from "../markdown.js";
import {
  actionsSpec, extractActions, stripActionBlocks,
  runAction, describeAction, isWriteAction,
} from "../agentActions.js";

// 每个卡片的助手历史：{ cardId: [{role, content, ts, actions?, toolResults?}] }
const aideHistories = new Map();

function getAideHistory(cardId){
  if (!aideHistories.has(cardId)) aideHistories.set(cardId, []);
  return aideHistories.get(cardId);
}

export function renderAidePanel(){
  const root = $("#pane-aide");
  if (!root) return;
  const card = loadCard(state.session.cardId);
  if (!card){
    root.innerHTML = `
      <div class="panel-section">
        <h4>🤖 AI 助手</h4>
        <div class="tip">先选择一张卡片，再来问设定 / 查资料 / 求建议。</div>
      </div>
    `;
    return;
  }
  root.innerHTML = `
    <div class="aide-wrap">
      <div class="aide-head">
        <h4>🤖 AI 助手</h4>
        <button class="btn-icon" id="aide-clear" title="清空助手历史">✕</button>
      </div>
      <div class="tip" style="margin-bottom:10px">
        独立于主对话。它能看到当前卡片、世界书、最近剧情和<b>完整 prompt</b>，
        也能替你改预设 / 卡片 / 世界书——<b>但每次修改都会先问你</b>。
      </div>
      <div id="aide-log" class="aide-log"></div>
      <div class="aide-input-row">
        <textarea id="aide-input" rows="2" placeholder="问点什么，或直接说「把温度调到 0.6」… (Enter 发送)"></textarea>
        <button class="btn-send" id="aide-send" style="padding:0 14px">发送</button>
      </div>
    </div>
  `;
  renderAideHistory();
  $("#aide-send").onclick = doAideSend;
  $("#aide-input").onkeydown = e => {
    if (e.key === "Enter" && !e.shiftKey){
      e.preventDefault();
      doAideSend();
    }
  };
  $("#aide-clear").onclick = () => {
    if (!confirm("清空助手对话历史？")) return;
    aideHistories.set(card.id, []);
    renderAideHistory();
  };
}

function renderAideHistory(){
  const log = $("#aide-log");
  if (!log) return;
  const card = loadCard(state.session.cardId);
  if (!card) return;
  const history = getAideHistory(card.id);
  log.innerHTML = "";
  if (history.length === 0){
    log.innerHTML = `<div class="muted-tip" style="padding:20px;text-align:center;line-height:1.9">
      还没有对话。试试：<br>
      「现在真正发给模型的 prompt 长什么样？」<br>
      「英文卡老回中文，帮我看看语言锁定生效了吗？」<br>
      「温度调到 0.6，历史保留 30 条」
    </div>`;
    return;
  }
  history.forEach(m => appendAideMsg(m));
  log.scrollTop = log.scrollHeight;
}

function appendAideMsg(m){
  const log = $("#aide-log");
  if (!log) return null;
  const div = document.createElement("div");
  div.className = "aide-msg " + m.role;
  const speaker = m.role === "user" ? "你" : "助手";
  div.innerHTML = `
    <div class="aide-msg-name">${esc(speaker)}</div>
    <div class="aide-msg-content"></div>
  `;
  const contentEl = div.querySelector(".aide-msg-content");
  contentEl.innerHTML = renderMarkdown(m.content || "");
  log.appendChild(div);

  // 渲染动作卡片
  if (Array.isArray(m.actions) && m.actions.length){
    for (const act of m.actions) appendActionCard(div, m, act);
  }
  return div;
}

/* ============== 动作卡片 ============== */
function appendActionCard(hostDiv, msg, act){
  const wrap = document.createElement("div");

  const render = () => {
    const statusText = {
      pending: act.write ? "待你确认" : "待执行",
      running: "执行中…",
      done: "已执行",
      ignored: "已忽略",
      error: "执行失败",
    }[act.status || "pending"];

    wrap.className = "aide-action " + (act.write ? "write" : "read") + " " + (act.status || "pending");
    wrap.innerHTML = `
      <div class="aide-action-head">
        <span class="aide-action-icon">${act.write ? "✏️" : "📖"}</span>
        <span class="aide-action-name">${esc(act.action)}</span>
        <span class="aide-action-status">${esc(statusText)}</span>
      </div>
      <div class="aide-action-desc">${esc(act.desc || "")}</div>
      <details class="aide-action-args">
        <summary>参数</summary>
        <pre>${esc(JSON.stringify(act.args || {}, null, 2))}</pre>
      </details>
      ${act.resultText ? `<div class="aide-action-result"><pre>${esc(act.resultText)}</pre></div>` : ""}
      ${act.status === "pending" ? `
        <div class="aide-action-btns">
          <button class="btn-mini" data-act="run">${act.write ? "确认执行" : "执行"}</button>
          <button class="btn-mini" data-act="ignore">${act.write ? "不用了" : "忽略"}</button>
        </div>` : ""}
    `;

    wrap.querySelector('[data-act="run"]')?.addEventListener("click", async () => {
      act.status = "running";
      render();
      try {
        const result = runAction(act.action, act.args);
        act.status = "done";
        act.resultText = JSON.stringify(result, null, 2).slice(0, 3000);
        // 结果回灌给助手，下一轮它就知道改动生效了
        msg.toolResults = msg.toolResults || [];
        msg.toolResults.push({ action: act.action, text: act.resultText });
        toast(`${act.action} 已执行`, "ok");
        refreshAfterWrite(act.action);
      } catch (e){
        act.status = "error";
        act.resultText = String(e.message || e);
        msg.toolResults = msg.toolResults || [];
        msg.toolResults.push({ action: act.action, text: "失败：" + act.resultText });
        toast("执行失败：" + act.resultText.slice(0, 80), "err");
      }
      render();
    });

    wrap.querySelector('[data-act="ignore"]')?.addEventListener("click", () => {
      act.status = "ignored";
      render();
    });
  };
  render();
  hostDiv.appendChild(wrap);
}

/** 写入动作执行后，让对应面板和数据立刻反映变化 */
function refreshAfterWrite(actionName){
  const tasks = [];
  if (/preset|language|temperature/.test(actionName)){
    tasks.push(import("./presetPanel.js").then(m => {
      m.renderPresetPanel();
      m.renderPresetSelect?.();
    }).catch(() => {}));
  }
  if (/card|lore|author_note|quick_reply/.test(actionName)){
    tasks.push(import("./cardList.js").then(m => m.renderCardList()).catch(() => {}));
    tasks.push(import("./lorePanel.js").then(m => m.renderLorePanel()).catch(() => {}));
  }
  if (/card|lore|author_note|quick_reply|rewrite_last_reply/.test(actionName)){
    tasks.push(import("./chatView.js").then(m => m.renderChatHistory()).catch(() => {}));
  }
  return Promise.all(tasks);
}

/* ============== 发送 ============== */
async function doAideSend(){
  const card = loadCard(state.session.cardId);
  if (!card) return;
  if (!hasApi()){
    toast("请先在顶栏配置 API", "err");
    return;
  }
  const input = $("#aide-input");
  const sendBtn = $("#aide-send");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  sendBtn.disabled = true;

  const history = getAideHistory(card.id);
  const userMsg = { role: "user", content: text, ts: Date.now() };
  history.push(userMsg);
  appendAideMsg(userMsg);

  // 占位助手气泡
  const log = $("#aide-log");
  const assistantDiv = document.createElement("div");
  assistantDiv.className = "aide-msg assistant";
  assistantDiv.innerHTML = `
    <div class="aide-msg-name">助手</div>
    <div class="aide-msg-content"><span class="typing-cursor"></span></div>
  `;
  log.appendChild(assistantDiv);
  const contentEl = assistantDiv.querySelector(".aide-msg-content");
  log.scrollTop = log.scrollHeight;

  try {
    // 构造上下文：卡片 + 世界书命中 + 最近主对话 + 动作协议
    const preset = getActivePreset();
    const userName = preset.userName || "你";
    const charName = card.data.name || "角色";
    const d = card.data;

    const recentMain = state.session.history.slice(-8).map(m => {
      const who = m.role === "user" ? userName : (m.role === "assistant" ? charName : "旁白");
      return `【${who}】${(m.content || "").slice(0, 250)}`;
    }).join("\n");

    const loreActive = state.session.loreActive?.injectedText || "";

    const systemPrompt = `你是一个角色扮演/小说创作工具里的"操作助手"。用户会向你提问，也可能让你直接改工具设置。

【当前角色卡】${charName}
描述：${(d.description || "").slice(0, 400)}
性格：${(d.personality || "").slice(0, 200)}
场景：${(d.scenario || "").slice(0, 300)}

【当前预设】${preset.name}
温度：${preset.temperature}　长度上限：${preset.maxTokens}　历史保留：${preset.historyTail} 条
输出语言：${preset.language || "auto"}　禁止出戏：${preset.suppressOOC !== false ? "开" : "关"}

${loreActive ? "【本轮世界书命中】\n" + loreActive.slice(0, 500) : ""}

【最近主对话】（最近 8 条）
${recentMain || "（尚无剧情）"}

【用户身份】${userName}

【行为准则】
- 以旁观者视角分析和回答，**不要扮演 ${charName}**，不要续写剧情
- 简洁、直接、有建设性；默认 200 字以内，除非用户要求展开
- 用户问"该往哪走"时，给出 2-3 个具体建议
- 需要先了解现状时，先调只读动作，别瞎猜
- 不要向用户索要 API Key，也不要讨论密钥类内容

${actionsSpec()}`;

    // 组装助手历史（带上上一轮动作的工具返回结果，让模型知道自己改了啥）
    const aideMsgs = [{ role: "system", content: systemPrompt }];
    for (const m of history.slice(-6, -1)){
      aideMsgs.push({ role: m.role, content: m.content });
      if (Array.isArray(m.toolResults) && m.toolResults.length){
        aideMsgs.push({
          role: "user",
          content: "【动作返回】\n" + m.toolResults.map(t => `▸ ${t.action}\n${t.text}`).join("\n\n"),
        });
      }
    }
    aideMsgs.push({ role: "user", content: text });

    let full = "";
    await callLLM(aideMsgs, {
      stream: true,
      temperature: 0.6,
      maxTokens: 900,
      onChunk: (d, f, info) => {
        full = f;
        contentEl.textContent = f;
        if (!f && info?.reasoning){
          contentEl.innerHTML = "";
          const tip = document.createElement("div");
          tip.className = "stream-thinking";
          tip.textContent = `🧠 思考中… ${info.reasoning.length} 字`;
          contentEl.appendChild(tip);
        } else if (f){
          const cursor = document.createElement("span");
          cursor.className = "typing-cursor";
          contentEl.appendChild(cursor);
        }
        log.scrollTop = log.scrollHeight;
      },
    });

    // 解析动作 → 正文去掉 JSON → 渲染动作卡片
    const acts = extractActions(full);
    const visible = stripActionBlocks(full, acts);
    contentEl.innerHTML = renderMarkdown(visible || "（只有动作，没有正文）");

    const assistantRecord = {
      role: "assistant",
      content: visible,
      ts: Date.now(),
      actions: acts.map(a => ({
        action: a.action,
        args: a.args,
        desc: describeAction(a.action, a.args),
        write: isWriteAction(a.action),
        status: "pending",
      })),
    };
    history.push(assistantRecord);

    // 只读动作：立即执行，结果折叠展示
    for (const rec of assistantRecord.actions){
      if (rec.write) continue;
      try {
        const result = runAction(rec.action, rec.args);
        rec.status = "done";
        rec.resultText = JSON.stringify(result, null, 2).slice(0, 3000);
        assistantRecord.toolResults = assistantRecord.toolResults || [];
        assistantRecord.toolResults.push({ action: rec.action, text: rec.resultText });
      } catch (e){
        rec.status = "error";
        rec.resultText = String(e.message || e);
      }
    }

    // 整段重渲染，把动作卡片挂上去
    assistantDiv.remove();
    appendAideMsg(assistantRecord);
    log.scrollTop = log.scrollHeight;
  } catch (e){
    contentEl.innerHTML = `<span style="color:var(--red)">生成失败：${esc(String(e.message).slice(0, 120))}</span>`;
    history.pop();
  } finally {
    sendBtn.disabled = false;
    input.focus();
  }
}
