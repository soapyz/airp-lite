// ui/storyPanel.js - 故事状态 / 进度记账（梨园·即时状态与登场名录）
// 主对话每拍完成后，旁路调 LLM 提取「时间/地点/物品/在场人物」，
// 存进卡片扩展，注入下一拍 prompt，防止设定漂移。
import { $, esc, toast, extractJson } from "../utils.js";
import { state, loadCard, saveCard, hasApi } from "../store.js";
import { callLLM } from "../api.js";

export function getStoryState(cardId){
  const card = loadCard(cardId || state.session.cardId);
  if (!card) return null;
  if (!card.data.extensions) card.data.extensions = {};
  if (!card.data.extensions.storyState){
    card.data.extensions.storyState = {
      enabled: true,
      time: "",
      place: "",
      items: [],
      npcs: [],
      summary: "",
      updatedAt: 0,
    };
  }
  return card.data.extensions.storyState;
}

export function renderStoryPanel(){
  const root = $("#pane-story");
  if (!root) return;
  const card = loadCard(state.session.cardId);
  if (!card){
    root.innerHTML = `<div class="muted-tip" style="padding:20px;text-align:center">先选择一张卡片</div>`;
    return;
  }
  const st = getStoryState(card.id);
  const updatedStr = st.updatedAt ? new Date(st.updatedAt).toLocaleTimeString("zh-CN", { hour12: false }) : "从未";
  root.innerHTML = `
    <div class="panel-section">
      <h4>📋 故事状态 / 登场名录</h4>
      <div class="tip" style="margin-bottom:10px">
        旁路自动记账：每拍对话结束后，AI 会提取"时间/地点/物品/在场人物"，<br>
        并注入下一拍 prompt，<b>防止设定漂移</b>。<br>
        最后更新：${updatedStr}
      </div>
      <div class="form-row">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="ss-enabled" ${st.enabled ? "checked" : ""}>
          <span>启用自动记账</span>
        </label>
      </div>
      <div class="form-row">
        <label>🕐 时间</label>
        <input type="text" id="ss-time" value="${esc(st.time)}" placeholder="例：雪夜 / 三天后清晨">
      </div>
      <div class="form-row">
        <label>📍 地点</label>
        <input type="text" id="ss-place" value="${esc(st.place)}" placeholder="例：青州郊野破庙">
      </div>
      <div class="form-row">
        <label>🎒 随身物品 / 关键道具</label>
        <textarea id="ss-items" rows="3" placeholder="每行一件">${esc((st.items || []).join("\n"))}</textarea>
      </div>
      <div class="form-row">
        <label>👥 在场人物 / 已登场 NPC</label>
        <textarea id="ss-npcs" rows="4" placeholder="每行一人，可加一句状态">${esc((st.npcs || []).join("\n"))}</textarea>
      </div>
      <div class="form-row">
        <label>📜 剧情摘要</label>
        <textarea id="ss-summary" rows="4" placeholder="一段简短剧情回顾（自动维护）">${esc(st.summary)}</textarea>
      </div>
      <div class="form-row" style="display:flex;gap:8px">
        <button class="btn-solid" id="ss-save" style="flex:1">保存</button>
        <button class="btn-ghost" id="ss-update-now" style="flex:1">立即让 AI 重提取</button>
      </div>
    </div>
  `;
  $("#ss-save").onclick = () => {
    st.enabled = $("#ss-enabled").checked;
    st.time = $("#ss-time").value.trim();
    st.place = $("#ss-place").value.trim();
    st.items = $("#ss-items").value.split("\n").map(s => s.trim()).filter(Boolean);
    st.npcs = $("#ss-npcs").value.split("\n").map(s => s.trim()).filter(Boolean);
    st.summary = $("#ss-summary").value.trim();
    saveCard(card);
    toast("故事状态已保存", "ok");
  };
  $("#ss-update-now").onclick = () => {
    updateStoryStateNow(card.id, true).then(ok => {
      if (ok) renderStoryPanel();
    });
  };
}

/**
 * 主对话每次结束后调用：旁路 LLM 提取故事状态
 * - 失败静默（不影响主流程）
 * - 已有 state 基础上做"增量更新"
 */
export async function updateStoryStateAfterTurn(cardId){
  const card = loadCard(cardId);
  if (!card) return false;
  const st = getStoryState(cardId);
  if (!st.enabled) return false;
  if (!hasApi()) return false;

  // 取最近 4 条主对话（减少 token）
  const recent = state.session.history.slice(-4);
  if (recent.length === 0) return false;

  const recentText = recent.map(m => {
    const who = m.role === "user" ? "用户" : "角色";
    return `【${who}】${(m.content || "").slice(0, 400)}`;
  }).join("\n");

  const sysPrompt = `你是一个剧情状态记录员。读下面的对话，更新一份"故事状态档案"。

【当前档案】（可能为空，可能在错误就改）
时间：${st.time || "（未记录）"}
地点：${st.place || "（未记录）"}
随身物品：${(st.items || []).join("、") || "（未记录）"}
在场人物：${(st.npcs || []).join("、") || "（未记录）"}
剧情摘要：${st.summary || "（未记录）"}

【最近对话】
${recentText}

【任务】
输出一个 JSON（不要任何其他文字），格式：
{
  "time": "更新时间（如果剧情里有变化；没变化保持原样）",
  "place": "更新地点",
  "items": ["道具1", "道具2"],
  "npcs": ["人物A(状态)", "人物B(状态)"],
  "summary": "一句简短剧情回顾（40字内）"
}

要求：
- 只输出 JSON，无前后缀
- 没变化的字段保持原值
- 不要瞎编，对话里没说的就保持"未记录"`;

  try {
    let full = "";
    await callLLM([
      { role: "system", content: sysPrompt },
      { role: "user", content: "请更新档案：" },
    ], {
      stream: true,
      temperature: 0.3,
      maxTokens: 500,
      onChunk: (d, f) => { full = f; },
    });
    const json = extractJson(full);
    if (!json) return false;
    if (typeof json.time === "string" && json.time && !json.time.includes("未记录")) st.time = json.time;
    if (typeof json.place === "string" && json.place && !json.place.includes("未记录")) st.place = json.place;
    if (Array.isArray(json.items)) st.items = json.items.filter(s => typeof s === "string" && s).slice(0, 10);
    if (Array.isArray(json.npcs)) st.npcs = json.npcs.filter(s => typeof s === "string" && s).slice(0, 12);
    if (typeof json.summary === "string" && json.summary) st.summary = json.summary;
    st.updatedAt = Date.now();
    saveCard(card);
    return true;
  } catch (e){
    console.warn("[story] 更新失败", e);
    return false;
  }
}

/** 手动立即更新（按钮触发，带 toast） */
export async function updateStoryStateNow(cardId, showToast){
  if (!hasApi()){
    if (showToast) toast("请先配置 API", "err");
    return false;
  }
  if (state.session.history.length === 0){
    if (showToast) toast("还没有对话可提取", "err");
    return false;
  }
  if (showToast) toast("AI 正在重新提取故事状态…", "ok");
  const ok = await updateStoryStateAfterTurn(cardId);
  if (showToast){
    toast(ok ? "已更新故事状态" : "更新失败，AI 输出无法解析", ok ? "ok" : "err");
  }
  return ok;
}

/**
 * 生成注入 prompt 的"故事状态"文本（promptBuilder 调用）
 */
export function buildStoryStateInjection(cardId){
  const st = getStoryState(cardId);
  if (!st || !st.enabled) return "";
  const hasContent = st.time || st.place || (st.items && st.items.length) || (st.npcs && st.npcs.length) || st.summary;
  if (!hasContent) return "";
  const parts = [];
  parts.push("【剧情状态档案】（每拍锚定，不要与之前的设定冲突）");
  if (st.time) parts.push(`时间：${st.time}`);
  if (st.place) parts.push(`地点：${st.place}`);
  if (st.items && st.items.length) parts.push(`随身物品：${st.items.join("、")}`);
  if (st.npcs && st.npcs.length) parts.push(`在场人物：${st.npcs.join("、")}`);
  if (st.summary) parts.push(`剧情回顾：${st.summary}`);
  parts.push("请保持与上述状态一致；剧情推进后这些状态会同步更新。");
  return parts.join("\n");
}
