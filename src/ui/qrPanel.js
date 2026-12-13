// ui/qrPanel.js - 快捷回复编辑面板（SillyTavern C）
// 快捷回复：卡片级自定义按钮，点击后内容直接填入输入框（可编辑）或直接发送
import { $, $$, toast, genId, esc, onSafeClick } from "../utils.js";
import { state, loadCard, saveCard } from "../store.js";

export function getQuickReplies(cardId){
  const card = loadCard(cardId || state.session.cardId);
  if (!card) return [];
  if (!card.data.extensions) card.data.extensions = {};
  if (!Array.isArray(card.data.extensions.quickReplies)){
    card.data.extensions.quickReplies = [];
  }
  return card.data.extensions.quickReplies;
}

/**
 * 所有写操作都走这里：读一次 → 改 → 存 → 重绘。
 *
 * 以前的写法是 renderQrPanel 先 loadCard 拿对象 A，getQuickReplies() 内部又
 * loadCard 拿对象 B，改的是 B 里的数组、存的是 A —— 于是"点添加没反应"，
 * 改文字、勾选直接发送、删除也全部丢失。loadCard 每次都 JSON.parse 出新对象，
 * 靠共享引用是不成立的。
 */
function mutateQrs(cardId, fn, { rerender = true } = {}){
  const card = loadCard(cardId || state.session.cardId);
  if (!card) return null;
  card.data = card.data || {};
  card.data.extensions = card.data.extensions || {};
  if (!Array.isArray(card.data.extensions.quickReplies)) card.data.extensions.quickReplies = [];
  const list = card.data.extensions.quickReplies;
  const result = fn(list, card);
  saveCard(card);
  if (rerender) renderQrList(card);
  renderQuickRepliesBar();
  return result;
}

export function renderQrPanel(){
  const root = $("#pane-qr");
  if (!root) return;
  const card = loadCard(state.session.cardId);
  if (!card){
    root.innerHTML = `<div class="muted-tip" style="padding:20px;text-align:center">先选择一张卡片</div>`;
    return;
  }
  root.innerHTML = `
    <div class="panel-section">
      <h4>⚡ 快捷回复按钮</h4>
      <div class="tip" style="margin-bottom:10px">
        在聊天输入框上方显示一排按钮，点击把内容填进输入框（勾选"直接发送"则立即发出）。<br>
        常用来放高频动作、口头禅、场景切换这类固定输入。
      </div>
      <div id="qr-list"></div>
      <button class="btn-ghost" id="qr-add" style="width:100%;margin-top:8px">+ 添加按钮</button>
    </div>
  `;
  renderQrList(card);
  $("#qr-add").onclick = () => {
    mutateQrs(card.id, list => {
      list.push({ id: genId("qr"), label: "新按钮", text: "", autoSend: false });
    });
    // 新条目在列表最下方，滚过去并把光标放进去，别让用户以为没反应
    const items = $$("#qr-list .qr-item");
    const last = items[items.length - 1];
    if (last){
      last.scrollIntoView({ block: "nearest" });
      const input = last.querySelector(".qr-label");
      if (input){ input.focus(); input.select(); }
    }
    toast("已添加，改一下按钮文字和内容即可", "ok");
  };
}

function renderQrList(card){
  const wrap = $("#qr-list");
  if (!wrap) return;
  const qrs = getQuickReplies(card.id);
  if (qrs.length === 0){
    wrap.innerHTML = `<div class="muted-tip" style="padding:12px;text-align:center">还没有按钮</div>`;
    return;
  }
  wrap.innerHTML = "";
  qrs.forEach(qr => {
    const div = document.createElement("div");
    div.className = "qr-item";
    div.innerHTML = `
      <div class="qr-row">
        <input type="text" class="qr-label" value="${esc(qr.label)}" placeholder="按钮文字" maxlength="12">
        <button class="btn-icon qr-del" title="删除">✕</button>
      </div>
      <textarea class="qr-text" rows="2" placeholder="填入输入框的内容">${esc(qr.text)}</textarea>
      <label class="qr-autosend">
        <input type="checkbox" class="qr-auto" ${qr.autoSend ? "checked" : ""}>
        <span>点击后直接发送（不进入输入框）</span>
      </label>
    `;
    div.querySelector(".qr-label").onchange = e => {
      const v = e.target.value.trim() || "未命名";
      mutateQrs(card.id, list => {
        const t = list.find(x => x.id === qr.id);
        if (t) t.label = v;
      }, { rerender: false });
    };
    div.querySelector(".qr-text").onchange = e => {
      const v = e.target.value;
      mutateQrs(card.id, list => {
        const t = list.find(x => x.id === qr.id);
        if (t) t.text = v;
      }, { rerender: false });
    };
    div.querySelector(".qr-auto").onchange = e => {
      const v = e.target.checked;
      mutateQrs(card.id, list => {
        const t = list.find(x => x.id === qr.id);
        if (t) t.autoSend = v;
      }, { rerender: false });
    };
    div.querySelector(".qr-del").onclick = () => {
      if (!confirm(`删除按钮「${qr.label}」？`)) return;
      mutateQrs(card.id, list => {
        const i = list.findIndex(x => x.id === qr.id);
        if (i >= 0) list.splice(i, 1);
      });
      toast("已删除", "ok");
    };
    wrap.appendChild(div);
  });
}

/** 在聊天工具栏上方渲染快捷回复按钮（chatView 在卡片切换时调用） */
export function renderQuickRepliesBar(){
  const bar = $("#quick-replies-bar");
  if (!bar) return;
  const card = loadCard(state.session.cardId);
  if (!card){
    bar.style.display = "none";
    return;
  }
  const qrs = getQuickReplies(card.id);
  if (qrs.length === 0){
    bar.style.display = "none";
    return;
  }
  bar.style.display = "flex";
  bar.innerHTML = "";
  qrs.forEach(qr => {
    const btn = document.createElement("button");
    btn.className = "qr-btn";
    btn.textContent = qr.label;
    btn.title = qr.text.length > 60 ? qr.text.slice(0, 60) + "…" : qr.text;
    btn.onclick = null;
    onSafeClick(btn, () => {
      const input = $("#chat-input");
      if (!input) return;
      // 面板里可能刚改过文案，读最新的那份，别用渲染时的快照
      const fresh = getQuickReplies(card.id).find(x => x.id === qr.id) || qr;
      if (fresh.autoSend){
        input.value = fresh.text;
        $("#btn-send")?.click();
      } else {
        input.value = fresh.text;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });
    bar.appendChild(btn);
  });
}
