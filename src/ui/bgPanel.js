// ui/bgPanel.js - 聊天背景图（SillyTavern G）
// 给 #chat-panel 设置背景图（用户上传），带透明度滑杆
import { $, toast } from "../utils.js";
import { state, loadCard, saveCard } from "../store.js";
import { uploadAvatar, getAvatarUrl, deleteAvatar } from "../avatarManager.js";

export function renderBgPanel(){
  const root = $("#pane-bg");
  if (!root) return;
  const card = loadCard(state.session.cardId);
  if (!card){
    root.innerHTML = `<div class="muted-tip" style="padding:20px;text-align:center">先选择一张卡片</div>`;
    return;
  }
  if (!card.data.extensions) card.data.extensions = {};
  const bg = card.data.extensions.chatBg || { avatarId: null, opacity: 0.3, blur: 0, fit: "cover" };

  root.innerHTML = `
    <div class="panel-section">
      <h4>🖼 聊天背景图</h4>
      <div class="tip" style="margin-bottom:10px">
        给当前卡片的聊天背景换成图片。<br>
        <b>SillyTavern 的 Chat Background 同款。</b>不同卡片可以配不同的氛围图。
      </div>
      <div class="tip" style="margin-bottom:10px;line-height:1.75">
        <b>尺寸建议：16:9，长边 ≥1920px</b>（如 1920×1080）。<br>
        中栏实际宽度 ≈ 窗口宽 − 240（卡片列表）− 300（右栏），1080p 屏上大约只有 900px，
        所以「铺满」会把左右两侧裁掉 —— <b>把主体放在画面正中央</b>。想整张都看见就选「完整显示」，
        或把不透明度降到 15~25% 只当氛围层。
      </div>
      <div id="bg-preview" class="bg-preview">
        <div class="muted-tip">尚未设置</div>
      </div>
      <div class="form-row">
        <label>选择图片</label>
        <input type="file" id="bg-file" accept="image/*" style="display:none">
        <button class="btn-ghost" id="bg-pick" style="width:100%">📂 上传背景图</button>
      </div>
      <div class="form-row">
        <label>铺放方式</label>
        <select id="bg-fit" style="width:100%">
          <option value="cover" ${(bg.fit || "cover") === "cover" ? "selected" : ""}>铺满裁切（不留白，两侧可能被切）</option>
          <option value="contain" ${bg.fit === "contain" ? "selected" : ""}>完整显示（整张可见，上下或左右留白）</option>
        </select>
      </div>
      <div class="form-row">
        <label>不透明度 <span id="bg-opacity-label">${Math.round((bg.opacity || 0.3) * 100)}%</span></label>
        <input type="range" id="bg-opacity" min="10" max="80" step="1" value="${Math.round((bg.opacity || 0.3) * 100)}" style="width:100%">
        <div class="tip">数值越大背景越明显，推荐 25-45%（气泡本身不透明，所以透出的部分主要是气泡间空隙）</div>
      </div>
      <div class="form-row">
        <label>模糊 <span id="bg-blur-label">${bg.blur || 0}px</span></label>
        <input type="range" id="bg-blur" min="0" max="20" step="1" value="${bg.blur || 0}" style="width:100%">
        <div class="tip">背景图模糊程度，让对话更易读</div>
      </div>
      <div class="form-row" style="display:flex;gap:8px">
        <button class="btn-ghost" id="bg-clear" style="flex:1;color:var(--red,#e63946)">✕ 清除背景</button>
      </div>
    </div>
  `;

  // 显示预览
  refreshBgPreview(card);
  refreshChatBg(card);

  $("#bg-pick").onclick = () => $("#bg-file").click();
  $("#bg-file").onchange = async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      // 如果之前有旧背景，先删
      if (bg.avatarId){
        try { await deleteAvatar(bg.avatarId); } catch {}
      }
      const r = await uploadAvatar(file);
      bg.avatarId = r.avatarId;
      card.data.extensions.chatBg = bg;
      saveCard(card);
      refreshBgPreview(card);
      refreshChatBg(card);
      toast("背景已更新", "ok");
    } catch (err){
      toast("上传失败：" + err.message, "err");
    }
    e.target.value = "";
  };

  $("#bg-opacity").oninput = e => {
    const v = parseInt(e.target.value);
    $("#bg-opacity-label").textContent = v + "%";
    bg.opacity = v / 100;
    card.data.extensions.chatBg = bg;
    saveCard(card);
    refreshChatBg(card);
  };
  $("#bg-blur").oninput = e => {
    const v = parseInt(e.target.value);
    $("#bg-blur-label").textContent = v + "px";
    bg.blur = v;
    card.data.extensions.chatBg = bg;
    saveCard(card);
    refreshChatBg(card);
  };
  $("#bg-fit").onchange = e => {
    bg.fit = e.target.value === "contain" ? "contain" : "cover";
    card.data.extensions.chatBg = bg;
    saveCard(card);
    refreshChatBg(card);
    toast(bg.fit === "contain" ? "已改为完整显示（可能留白）" : "已改为铺满裁切", "ok");
  };
  $("#bg-clear").onclick = async () => {
    if (!bg.avatarId){ toast("本来就没有背景", "err"); return; }
    if (!confirm("清除当前卡片的聊天背景图？")) return;
    try { await deleteAvatar(bg.avatarId); } catch {}
    bg.avatarId = null;
    card.data.extensions.chatBg = bg;
    saveCard(card);
    refreshBgPreview(card);
    refreshChatBg(card);
    toast("已清除", "ok");
  };
}

async function refreshBgPreview(card){
  const wrap = $("#bg-preview");
  if (!wrap) return;
  const bg = card.data.extensions?.chatBg;
  if (!bg?.avatarId){
    wrap.innerHTML = `<div class="muted-tip">尚未设置</div>`;
    return;
  }
  try {
    const url = await getAvatarUrl(bg.avatarId);
    wrap.innerHTML = url ? `<img src="${url}" alt="背景预览">` : `<div class="muted-tip">加载失败</div>`;
  } catch {
    wrap.innerHTML = `<div class="muted-tip">加载失败</div>`;
  }
}

/** 把当前卡片的背景应用到 #chat-panel */
export async function refreshChatBg(card){
  const panel = $("#chat-panel");
  if (!panel) return;
  const c = card || loadCard(state.session.cardId);
  const bg = c?.data?.extensions?.chatBg;
  if (!bg?.avatarId){
    panel.style.removeProperty("--chat-bg-url");
    panel.style.removeProperty("--chat-bg-opacity");
    panel.style.removeProperty("--chat-bg-blur");
    panel.style.removeProperty("--chat-bg-fit");
    panel.classList.remove("has-chat-bg");
    return;
  }
  try {
    const url = await getAvatarUrl(bg.avatarId);
    if (!url){
      panel.classList.remove("has-chat-bg");
      return;
    }
    panel.style.setProperty("--chat-bg-url", `url(${url})`);
    panel.style.setProperty("--chat-bg-opacity", String(bg.opacity ?? 0.3));
    panel.style.setProperty("--chat-bg-blur", (bg.blur ?? 0) + "px");
    panel.style.setProperty("--chat-bg-fit", bg.fit === "contain" ? "contain" : "cover");
    panel.classList.add("has-chat-bg");
  } catch (e){
    console.warn("[bg] 应用背景失败", e);
  }
}
