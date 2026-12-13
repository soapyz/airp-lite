// ui/cardLintModal.js - 角色卡体检报告
//
// 体检结果分三级：
//   ✕ error  会直接导致认错人 / 空白对话，建议立刻改
//   ! warn   会让输出质量下降，值得改
//   · info   知道就行，不一定改
//
// 修复只做"绝对不会改语义"的（去空白/回车、补 <START>、修占位符括号与大小写），
// 任何会动到内容的建议都只提示，不动手 —— 角色卡是创作者的，不是我的。
//
// ⚠ 体检弹窗走**独立浮层**（#lint-root），不能复用 #modal-root：
//   卡片体检是从「卡片编辑器」里点开的，而 openModal 是 innerHTML 覆盖整个容器，
//   一旦复用就把编辑器连人带表单一起冲掉 —— 表现就是"点了一键修复，表单没变"。
//   独立浮层让编辑器 DOM 一直活着，修完能立刻写回输入框。

import { $, $$, esc, toast } from "../utils.js";
import { lintCard, autoFixCard, formatReport } from "../cardLint.js";

const ROOT_ID = "lint-root";
const ICON = { error: "✕", warn: "!", info: "·" };
const ORDER = { error: 0, warn: 1, info: 2 };
const LEVEL_TEXT = { error: "必须修", warn: "建议修", info: "参考" };

function lintRoot(){
  let el = document.getElementById(ROOT_ID);
  if (!el){
    el = document.createElement("div");
    el.id = ROOT_ID;
    document.body.appendChild(el);
  }
  return el;
}
function openLintLayer(html){
  const r = lintRoot();
  r.innerHTML = html;
  const mask = r.querySelector(".modal-mask");
  if (mask){
    mask.onclick = e => { if (e.target === mask) closeLintLayer(); };
  }
}
function closeLintLayer(){
  const r = document.getElementById(ROOT_ID);
  if (r) r.innerHTML = "";
}

/**
 * @param {object} snapshot  当前编辑器里的卡片快照（未保存也能测）
 * @param {object} [opts]
 * @param {string} [opts.userName]    当前生效用户名
 * @param {Function} [opts.onFix]     点击"一键修复"后，把改好的字段写回表单
 * @param {Function} [opts.onJump]    点某条问题时，把编辑器滚到对应字段
 */
export function openCardLint(snapshot, opts = {}){
  let res = lintCard(snapshot, { userName: opts.userName });
  render();

  function render(){
    const issues = [...res.issues].sort((a, b) => ORDER[a.level] - ORDER[b.level]);
    const counts = { error: 0, warn: 0, info: 0 };
    issues.forEach(i => counts[i.level]++);
    const fixableN = issues.filter(i => i.fixable).length;

    const scoreColor = res.score >= 85 ? "var(--teal)" : res.score >= 60 ? "var(--gold)" : "var(--red)";

    const list = issues.length ? issues.map((i, n) => `
      <div class="lint-item lint-${i.level}" data-idx="${n}" ${i.field ? `data-field="${esc(i.field)}"` : ""}>
        <div class="lint-head">
          <span class="lint-ico">${ICON[i.level]}</span>
          <span class="lint-title">${esc(i.title)}</span>
          ${i.fixable ? `<span class="lint-fixable">可自动修</span>` : ""}
          <span class="lint-lv">${LEVEL_TEXT[i.level]}</span>
        </div>
        <div class="lint-detail">${esc(i.detail)}</div>
      </div>
    `).join("") : `<div class="lint-ok">✅ 没发现结构性问题。可以和这张卡聊了。</div>`;

    openLintLayer(`
      <div class="modal-mask">
        <div class="modal modal-wide">
          <button class="modal-close" data-lint-close>×</button>
          <h3>🔍 卡片体检 · ${esc(res.stats.name || "(未命名)")}</h3>

          <div class="lint-top">
            <div class="lint-score" style="color:${scoreColor}">
              <b>${res.score}</b><span>/100</span>
            </div>
            <div class="lint-stats">
              <span>人设约 <b>${res.stats.approxTokens}</b> tokens</span>
              <span>世界书 <b>${res.stats.enabledLore}</b>/${res.stats.loreEntries} 条启用</span>
              <span>开场白 <b>${res.stats.hasGreeting ? "有" : "无"}</b></span>
            </div>
            <div class="lint-counts">
              ${counts.error ? `<span class="lint-cnt red">${counts.error} 必须修</span>` : ""}
              ${counts.warn ? `<span class="lint-cnt gold">${counts.warn} 建议修</span>` : ""}
              ${counts.info ? `<span class="lint-cnt dim">${counts.info} 参考</span>` : ""}
            </div>
          </div>

          <div class="lint-list">${list}</div>

          <div class="modal-btns">
            <button class="btn-ghost" id="lint-fix" style="margin-right:auto"
              title="${fixableN ? `自动处理：${fixableN} 项（只动括号/空白/大小写，不改内容）` : "细项都要你确认，不能自动改"}">🧹 一键修复${fixableN ? `（${fixableN}）` : ""}</button>
            <button class="btn-ghost" id="lint-copy">复制报告</button>
            <button class="btn-solid" data-lint-close>关闭</button>
          </div>
        </div>
      </div>
    `);

    // 关闭
    $$(`#${ROOT_ID} [data-lint-close]`).forEach(b => { b.onclick = closeLintLayer; });

    // 点某条问题 → 跳到编辑器对应输入框（不关闭体检，方便一条条改）
    $$(`#${ROOT_ID} .lint-item[data-field]`).forEach(el => {
      el.style.cursor = "pointer";
      el.title = "点一下跳到编辑器里对应的输入框";
      el.onclick = () => {
        const f = el.dataset.field;
        if (!f || typeof opts.onJump !== "function") return;
        closeLintLayer();
        opts.onJump(f);
      };
    });

    const copyBtn = $(`#${ROOT_ID} #lint-copy`);
    if (copyBtn) copyBtn.onclick = async () => {
      const text = formatReport(res, res.stats.name);
      try {
        await navigator.clipboard.writeText(text);
        toast("报告已复制", "ok");
      } catch {
        // 非 https / 无剪贴板权限时退化成下载
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
        a.download = `体检_${res.stats.name || "card"}.txt`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        toast("已下载报告", "ok");
      }
    };

    // 一键修复：**任何时候都可点**。以前没可修项时按钮是 disabled 的，
    // 用户点下去毫无反馈，观感就是"这功能坏了"。
    const fixBtn = $(`#${ROOT_ID} #lint-fix`);
    if (fixBtn) fixBtn.onclick = () => {
      if (!fixableN){
        const firstError = issues.find(i => i.level === "error");
        toast(
          firstError
            ? `没有能自动修的项。第一条必须改的是「${firstError.title}」，点它可跳到对应输入框`
            : "没有能自动修的项，剩下的都要你自己确认",
          "info"
        );
        return;
      }
      const out = autoFixCard(snapshot);
      if (!out.changed.length){
        toast("检查过了，没有需要修的地方", "info");
        return;
      }
      // 写回编辑器表单（这一步以前因为编辑器 DOM 被体检弹窗顶掉而静默失效）
      if (typeof opts.onFix === "function") opts.onFix(snapshot);
      toast("已修：" + out.changed.join("、"), "ok");
      res = lintCard(snapshot, { userName: opts.userName });
      render();
    };
  }
}

export { closeLintLayer as closeLintModal };
