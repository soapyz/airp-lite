// ui/modal.js - 通用模态管理
import { $ } from "../utils.js";
import { isLocalEndpoint } from "../store.js";
import { webState, clearWebMemory } from "../webTools.js";

/** 打开模态（HTML 字符串） */
export function openModal(html){
  const root = $("#modal-root");
  if (!root) return;
  root.innerHTML = html;
  // 绑定关闭
  root.querySelectorAll("[data-close]").forEach(el => {
    el.onclick = closeModal;
  });
  const mask = root.querySelector(".modal-mask");
  if (mask){
    mask.onclick = e => {
      if (e.target === mask) closeModal();
    };
  }
}

/** 关闭模态 */
export function closeModal(){
  const root = $("#modal-root");
  if (root) root.innerHTML = "";
}

/* ============== 服务商预填表 ============== */
export const PROVIDERS = {
  deepseek: {
    label: "DeepSeek（云端 · 推荐）",
    base: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    keyPh: "sk-...",
    keyRequired: true,
    tip: "https://platform.deepseek.com 注册送额度",
  },
  llamacpp: {
    label: "llama.cpp（本地 · llama-server）",
    base: "http://127.0.0.1:8080/v1",
    model: "local-model",
    keyPh: "（本地服务可不填）",
    keyRequired: false,
    tip: "llama-server 默认 8080 端口；如果你用自己脚本里的端口（如 9931）就改这里。模型名随便填，llama-server 不校验，也可点「拉取」自动读取。你的启动脚本路径：D:\\AI\\GGUF\\启动-Qwen27B-稳定版.bat",
  },
  ollama: {
    label: "Ollama（本地）",
    base: "http://localhost:11434/v1",
    model: "qwen2.5:7b",
    keyPh: "（本地服务可不填）",
    keyRequired: false,
    tip: "本地运行无需联网；key 可留空；模型名用 `ollama list` 查看",
  },
  lmstudio: {
    label: "LM Studio（本地）",
    base: "http://localhost:1234/v1",
    model: "local-model",
    keyPh: "（本地服务可不填）",
    keyRequired: false,
    tip: "LM Studio → Developer → Start Server，端口默认 1234；模型名在 Server 页能看到",
  },
  koboldcpp: {
    label: "KoboldCpp（本地）",
    base: "http://localhost:5001/v1",
    model: "koboldcpp",
    keyPh: "（本地服务可不填）",
    keyRequired: false,
    tip: "本地运行；key 可留空。注意 KoboldCpp 需开启 OpenAI 兼容端点（启动参数 --usecublas 等不影响）",
  },
  openrouter: {
    label: "OpenRouter（云端 · 多模型）",
    base: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-3.5-sonnet",
    keyPh: "sk-or-...",
    keyRequired: true,
    tip: "一个 key 调百种模型（GPT/Claude/Gemini/Llama 等）",
  },
  custom: {
    label: "自定义 / 其他",
    base: "",
    model: "",
    keyPh: "sk-...",
    keyRequired: false,
    tip: "OpenAI 兼容协议的都行（通义/智谱/Kimi/Moonshot/vLLM...）",
  },
};

/** 根据 base 反查服务商 key */
function detectProvider(base){
  const b = String(base || "").replace(/\/+$/, "");
  for (const [k, p] of Object.entries(PROVIDERS)){
    if (k !== "custom" && p.base && p.base.replace(/\/+$/, "") === b) return k;
  }
  return "custom";
}

/** API 配置模态 */
export function openApiModal(){
  const { state } = window.__airp || {};
  if (!state) return;
  const cfg = state.apiCfg;
  const currentProvider = detectProvider(cfg.base);

  const providerOptions = Object.entries(PROVIDERS).map(([k, p]) =>
    `<option value="${k}" ${k === currentProvider ? "selected" : ""}>${p.label}</option>`
  ).join("");

  const html = `
    <div class="modal-mask">
      <div class="modal">
        <button class="modal-close" data-close>×</button>
        <h3>API 配置</h3>
        <div class="form-row">
          <label>服务商（选择后自动填 Base URL 和模型）</label>
          <select id="cfg-provider">${providerOptions}</select>
          <div class="tip" id="cfg-provider-tip"></div>
        </div>
        <div class="form-row">
          <label>Base URL（OpenAI 兼容）</label>
          <input id="cfg-base" value="${cfg.base || ""}" placeholder="https://api.deepseek.com/v1">
        </div>
        <div class="form-row">
          <label>API Key <span id="cfg-key-optional" style="display:none;color:var(--ink-faint);font-weight:400">（本地服务可留空）</span></label>
          <input id="cfg-key" type="password" value="${cfg.key || ""}" placeholder="sk-...">
          <div class="tip">仅存浏览器 localStorage，不会上传</div>
        </div>
        <div class="form-row">
          <label>模型</label>
          <div style="display:flex;gap:8px">
            <input id="cfg-model" value="${cfg.model || ""}" placeholder="deepseek-chat" style="flex:1">
            <button class="btn-ghost" id="btn-fetch-models" type="button" title="从 /v1/models 读取可用模型列表" style="flex-shrink:0;padding:8px 12px">↻ 拉取</button>
          </div>
          <div class="tip" id="cfg-model-tip"></div>
        </div>
        <div class="form-row">
          <label>上下文窗口（tokens）
            <span style="color:var(--ink-faint);font-weight:400">（工具栏圆圈用；留空/0 = 自动探测）</span>
          </label>
          <input id="cfg-ctx-size" type="number" min="0" step="1024"
                 value="${Number(cfg.ctxSize) > 0 ? Number(cfg.ctxSize) : ""}"
                 placeholder="自动：本地读 /props，在线按模型名估算">
          <div class="tip">
            本地 llama.cpp 会直接问服务要 <code>n_ctx</code> 真值；在线 API 没有这种接口，
            只能按模型公开规格估（DeepSeek 131k、GPT-4o 128k 等）。填了就一律以你填的为准。
          </div>
        </div>
        <div class="form-row">
          <label>消息结构
            <span style="color:var(--ink-faint);font-weight:400">（报「System message must be at the beginning」时切严格）</span>
          </label>
          <select id="cfg-msg-layout">
            <option value="auto" ${(cfg.msgLayout || "auto") === "auto" ? "selected" : ""}>自动（本地服务自动用严格）</option>
            <option value="strict" ${cfg.msgLayout === "strict" ? "selected" : ""}>严格（system 全部集中在开头）</option>
            <option value="loose" ${cfg.msgLayout === "loose" ? "selected" : ""}>宽松（保留末尾指令，兼容云端 API）</option>
          </select>
          <div class="tip">
            严格模式会把末尾的「语言/出戏硬约束」降级成 user 消息，内容不变、位置仍在最后，
            所以不会削弱语言锁定；只是部分模板不接受 system 夹在中间，才需要这样。
          </div>
        </div>
        <div class="form-row">
          <label>流式输出
            <span style="color:var(--ink-faint);font-weight:400">（关掉后一次性返回，看不到逐字效果）</span>
          </label>
          <select id="cfg-stream">
            <option value="on" ${cfg.streamEnabled !== false ? "selected" : ""}>开（逐字显示，推荐）</option>
            <option value="off" ${cfg.streamEnabled === false ? "selected" : ""}>关（等全部生成完再显示）</option>
          </select>
        </div>
        <div class="form-row">
          <label>思考模式
            <span style="color:var(--ink-faint);font-weight:400">（仅对 Qwen3 / DeepSeek-R1 这类思考模型有效）</span>
          </label>
          <select id="cfg-thinking">
            <option value="off" ${(cfg.thinking || "off") === "off" ? "selected" : ""}>关（首字更快，推荐）</option>
            <option value="auto" ${cfg.thinking === "auto" ? "selected" : ""}>自动（跟随模型默认）</option>
            <option value="on" ${cfg.thinking === "on" ? "selected" : ""}>开（保留完整思考链）</option>
          </select>
          <div class="tip">
            角色扮演基本用不到长推理。开着的话模型会先吐几百字「思考」再给正文，
            既慢又容易把 max_tokens 吃光导致正文为空。走 <code>chat_template_kwargs.enable_thinking</code>，
            服务端不认这个字段时会自动剥掉重试。
          </div>
        </div>
        <div class="form-row">
          <label>联网搜索
            <span style="color:var(--ink-faint);font-weight:400">（让模型能查新闻、读你贴的链接）</span>
          </label>
          <select id="cfg-websearch">
            <option value="off" ${cfg.webSearch === "off" ? "selected" : ""}>关（请求里不加任何联网字段）</option>
            <option value="auto" ${(!cfg.webSearch || cfg.webSearch === "auto") ? "selected" : ""}>自动（只在已知支持的服务商上开，推荐）</option>
            <option value="on" ${cfg.webSearch === "on" ? "selected" : ""}>开（不确定就挨个试，最多多花一轮请求）</option>
          </select>
          <div class="tip" id="cfg-websearch-tip">检测中…</div>
        </div>
        <div class="modal-btns">
          <button class="btn-test" id="btn-test-api">测试连接</button>
          <button class="btn-ghost" data-close>取消</button>
          <button class="btn-solid" id="btn-save-api">保存</button>
        </div>
      </div>
    </div>
  `;
  openModal(html);

  const providerSel = document.querySelector("#cfg-provider");
  const baseInput = document.querySelector("#cfg-base");
  const modelInput = document.querySelector("#cfg-model");
  const keyInput = document.querySelector("#cfg-key");
  const tipEl = document.querySelector("#cfg-provider-tip");
  const keyOptEl = document.querySelector("#cfg-key-optional");
  const modelTipEl = document.querySelector("#cfg-model-tip");

  function syncKeyHint(){
    const local = isLocalEndpoint(baseInput.value);
    keyOptEl.style.display = local ? "" : "none";
    keyInput.placeholder = local ? "（本地服务可不填）" : (PROVIDERS[providerSel.value]?.keyPh || "sk-...");
  }

  function updateProviderUI(){
    const k = providerSel.value;
    const p = PROVIDERS[k];
    if (!p) return;
    if (k !== "custom"){
      baseInput.value = p.base;
      modelInput.value = p.model;
    }
    tipEl.textContent = p.tip;
    modelTipEl.textContent = "";
    syncKeyHint();
  }
  providerSel.onchange = updateProviderUI;
  baseInput.oninput = syncKeyHint;
  updateProviderUI();

  /* ---------- 联网搜索：能力提示 ----------
   * 这里只做"说实话"：哪家支持、哪家不支持、是不是被拒过。
   * 真发不发字段由 api.js 决定，这里不冒充能开。
   */
  const webSel = document.querySelector("#cfg-websearch");
  const webTip = document.querySelector("#cfg-websearch-tip");
  const WEB_NOTE = {
    deepseek: "DeepSeek：服务端搜索 + 网页阅读，官方明确搜索与抓取不计费，只算 token。",
    openrouter: "OpenRouter：用它的 web 插件联网，是否可用取决于你选的那家上游模型。",
    dashscope: "通义：开启 enable_search。",
    generic: "未收录的服务商：会按候选字段试一次，被拒后自动停用，不会反复试。",
  };
  function syncWebTip(){
    if (!webSel || !webTip) return;
    if (webSel.value === "off"){
      webTip.textContent = "已关闭：请求体里不会出现任何联网字段（但「今天几号」仍会告诉模型）。";
      return;
    }
    const st = webState({ base: baseInput.value, model: modelInput.value });
    if (!st.supported){
      webTip.textContent = "这家用不了：" + (st.note || "该接口没有可用的服务端联网工具。");
      return;
    }
    if (st.blocked){
      webTip.innerHTML =
        `这家服务商拒过联网字段，已自动停用（不再每条消息先吃一个 400）。` +
        `<a href="javascript:void 0" id="lnk-web-reset">清掉记忆再试</a>`;
      const l = webTip.querySelector("#lnk-web-reset");
      if (l) l.onclick = () => {
        clearWebMemory();
        syncWebTip();
        webTip.textContent = "已清掉记忆：下次请求会重新尝试联网。";
      };
      return;
    }
    webTip.textContent = WEB_NOTE[st.provider] || "";
  }
  if (webSel) webSel.onchange = syncWebTip;
  baseInput.addEventListener("input", syncWebTip);
  modelInput.addEventListener("input", syncWebTip);
  syncWebTip();

  // 拉取模型列表（llama.cpp / Ollama / LM Studio / vLLM 都支持 GET /v1/models）
  const fetchBtn = document.querySelector("#btn-fetch-models");
  if (fetchBtn){
    fetchBtn.onclick = async () => {
      const base = baseInput.value.trim().replace(/\/+$/, "");
      if (!base){ modelTipEl.textContent = "先填 Base URL"; return; }
      fetchBtn.disabled = true;
      const old = fetchBtn.textContent;
      fetchBtn.textContent = "…";
      try {
        const headers = {};
        const k = keyInput.value.trim();
        if (k) headers.Authorization = "Bearer " + k;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const resp = await fetch(base + "/models", { headers, signal: ctrl.signal });
        clearTimeout(timer);
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const j = await resp.json();
        const ids = (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean);
        if (ids.length === 0) throw new Error("列表为空");
        modelTipEl.innerHTML =
          `找到 ${ids.length} 个模型，点击填入：` +
          ids.slice(0, 24).map(id =>
            `<a href="javascript:void 0" data-model="${String(id).replace(/"/g, "&quot;")}"
                style="display:inline-block;margin:4px 6px 0 0;padding:2px 8px;border:1px solid var(--line);border-radius:5px;font-size:11.5px;color:var(--teal);cursor:pointer">${String(id).replace(/</g, "&lt;")}</a>`
          ).join("");
        modelTipEl.querySelectorAll("[data-model]").forEach(a => {
          a.onclick = () => { modelInput.value = a.dataset.model; };
        });
      } catch (e){
        modelTipEl.textContent = "拉取失败：" + (e.name === "AbortError" ? "超时" : e.message);
      } finally {
        fetchBtn.disabled = false;
        fetchBtn.textContent = old;
      }
    };
  }
}
