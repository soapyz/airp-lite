// ui/notePanel.js - 作者注释面板（SillyTavern A）
// 作者注释：在 history 倒数第 N 条之后注入一条 system 消息，用于给 AI 强化设定
import { $, toast } from "../utils.js";
import { state, loadCard, saveCard } from "../store.js";

/** 拿当前卡片的作者注释配置 */
export function getAuthorNote(cardId){
  const card = loadCard(cardId || state.session.cardId);
  if (!card) return null;
  if (!card.data.extensions) card.data.extensions = {};
  if (!card.data.extensions.authorNote){
    card.data.extensions.authorNote = { text: "", depth: 4, enabled: false };
  }
  return card.data.extensions.authorNote;
}

export function renderNotePanel(){
  const root = $("#pane-note");
  if (!root) return;
  const card = loadCard(state.session.cardId);
  if (!card){
    root.innerHTML = `<div class="muted-tip" style="padding:20px;text-align:center">先选择一张卡片</div>`;
    return;
  }
  const note = getAuthorNote(card.id);
  root.innerHTML = `
    <div class="panel-section">
      <h4>📝 作者注释（Author's Note）</h4>
      <div class="tip" style="margin-bottom:10px">
        在对话历史的倒数第 N 条之后插入一条 system 提示，<br>
        用于中途强化设定、提醒 AI 当前阶段该注意什么。<br>
        <b> SillyTavern 的 Author's Note 同款功能。</b>
      </div>
      <div class="form-row">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="an-enabled" ${note.enabled ? "checked" : ""}>
          <span>启用作者注释</span>
        </label>
      </div>
      <div class="form-row">
        <label>插入深度（倒数第 N 条之后）</label>
        <select id="an-depth">
          ${[1,2,3,4,5,6,8,10].map(n => `<option value="${n}" ${note.depth === n ? "selected" : ""}>${n}</option>`).join("")}
        </select>
        <div class="tip">深度 1 = 放在最后一条消息后；深度 4 = 放在倒数第 4 条消息后（推荐 3-5）</div>
      </div>
      <div class="form-row">
        <label>注释内容</label>
        <textarea id="an-text" rows="8" placeholder="例如：&#10;【当前阶段：鲁智深刚刚大闹五台山】&#10;- 鲁智深此时心情烦躁，对佛门清规不耐烦&#10;- 接下来要安排他下山避难&#10;- 不要让他立刻拜师，先铺垫人物性格">${escapeHtml(note.text)}</textarea>
      </div>
      <div class="form-row">
        <button class="btn-solid" id="an-save" style="width:100%">保存</button>
      </div>
    </div>
  `;
  $("#an-save").onclick = () => {
    note.enabled = $("#an-enabled").checked;
    note.depth = parseInt($("#an-depth").value);
    note.text = $("#an-text").value;
    saveCard(card);
    toast("作者注释已保存" + (note.enabled ? "（已启用）" : "（未启用）"), "ok");
  };
}

function escapeHtml(s){
  return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;",
  }[c]));
}
