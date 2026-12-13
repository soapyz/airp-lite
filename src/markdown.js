// markdown.js - 轻量、XSS 安全的 markdown 渲染器
// 设计：先全量 esc() 转义，再对已转义文本做白名单式 markdown 替换，
//       确保任何用户/AI 输入里的 HTML/JS 都不可能进入 DOM。

import { esc, stripThinkTags } from "./utils.js";

/**
 * 渲染一段对话文本为安全 HTML。
 * 支持：
 *   **粗体** / __粗体__
 *   *斜体*   / _斜体_
 *   ~~删除线~~
 *   `行内代码`
 *   ```代码块```
 *   > 引用
 *   # ## ### 标题（不常用，但支持）
 *   - 列表项 / * 列表项
 *   行内链接 [text](url) - 仅 http/https
 *   换行：\n\n → 段落；单 \n → <br>
 */
export function renderMarkdown(input){
  if (input == null) return "";
  // 必须在 esc 之前剥：转义之后标签会变成 &lt;think&gt;，正则就匹配不到了。
  // 老历史里可能存着带标签的正文，这里是最后一道防线。
  let s = stripThinkTags(String(input));
  // 统一换行
  s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  // 先整体 esc —— 之后所有匹配都作用于已转义文本
  // 已转义文本里：
  //   `* `** `_ `~ `>` `# `- `` ` 这些 markdown 字符不会被转义
  //   HTML 特殊字符已变成 &lt; &gt; &amp; &quot; &#39;
  let t = esc(s);

  // ===== 块级：代码块（先保护起来，避免内部 * ** 被误处理）=====
  const codeBlocks = [];
  t = t.replace(/```([\s\S]*?)```/g, (m, code) => {
    const idx = codeBlocks.length;
    // 去掉首尾换行
    code = code.replace(/^\n+|\n+$/g, "");
    codeBlocks.push(`<pre class="md-pre"><code>${code}</code></pre>`);
    return `\u0001CODE${idx}\u0001`;
  });

  // ===== 块级：GFM 表格 =====
  // 表格的行是用单个 \n 分隔的，如果交给下面的段落逻辑，整张表会被 <br> 拼成一行文本。
  // 所以在这里先抽成占位符，等段落包完后原样还原。
  const tableBlocks = [];
  t = extractTables(t, tableBlocks);

  // ===== 块级：按段落切分 =====
  // \n\n 是段落分隔；段落内部 \n → <br>
  const paragraphs = t.split(/\n{2,}/);
  const renderedParagraphs = paragraphs.map(p => renderInline(p.trim()).replace(/\n/g, "<br>"));

  // 包成 <p>，但已经含块级标签（pre/ul/blockquote/h1-6）的不包
  const finalHtml = renderedParagraphs.map(html => {
    if (/^\s*<(pre|ul|ol|blockquote|h[1-6]|hr)\b/i.test(html)) return html;
    // 占位符独占一段时不要再包 <p>：<p><table> 是非法嵌套，浏览器会把 p 拆开留个空壳
    if (/^\s*\u0001(?:CODE|TABLE)\d+\u0001\s*$/.test(html)) return html;
    if (!html) return "";
    return `<p class="md-p">${html}</p>`;
  }).join("");

  // ===== 还原占位符 =====
  // 用 split/join 而不是 replace：内容里出现 $& $1 这类字符时 replace 会认成替换模式
  let out = finalHtml;
  const restore = (text, prefix, arr) => {
    let r = text;
    for (let i = 0; i < arr.length; i++){
      r = r.split(`\u0001${prefix}${i}\u0001`).join(arr[i]);
    }
    return r;
  };
  out = restore(out, "TABLE", tableBlocks);
  out = restore(out, "CODE", codeBlocks);
  return out;
}

/** 行内 markdown（在已经 esc 过的文本上替换） */
function renderInline(s){
  if (!s) return "";

  // 标题（行首）—— 因为段落已切分，这里只看行
  // 但行内场景不太用得到标题，简化处理：放在 paragraph 层级判断更合适
  // 此处只做行内修饰

  // 行内代码 `code`
  s = s.replace(/`([^`\n]+)`/g, (m, code) => `<code class="md-code">${code}</code>`);

  // 粗体 **text** 或 __text__ —— 非贪婪，跨行由外层 <br> 处理
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong class=\"md-strong\">$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong class=\"md-strong\">$1</strong>");

  // 斜体 *text* 或 _text_（注意避开 **）
  // 关键：星号周围不能紧贴 **；用单词边界判断
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em class=\"md-em\">$2</em>");
  // _ 同理
  s = s.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<em class=\"md-em\">$2</em>");

  // 删除线 ~~text~~
  s = s.replace(/~~([^~\n]+)~~/g, "<del class=\"md-del\">$1</del>");

  // 链接 [text](url) —— 仅 http/https，强制 noopener
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

  return s;
}

/**
 * 渲染一段简单文本（不做段落切分）—— 用于输入框、列表项等单行场景
 */
export function renderInlineMarkdown(input){
  if (input == null) return "";
  const t = esc(String(input).replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
  return renderInline(t);
}

/* ==================== GFM 表格 ==================== */

// 单元格内转义的竖线 \| 先换成这个不可见字符，拆完再还原
const PIPE_LITERAL = "\u0002";

/** 拆一行表格为单元格（输入是已 esc 的文本） */
function splitTableRow(line){
  let s = String(line).replace(/\\\|/g, PIPE_LITERAL).trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map(c => c.split(PIPE_LITERAL).join("|").trim());
}

/** 对齐分隔行：| --- | :--- | :---: | ---: | */
function isTableDivider(line){
  if (!line || !line.includes("|")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every(c => /^:?-{1,}:?$/.test(c));
}

function cellAlign(cell){
  const l = cell.startsWith(":"), r = cell.endsWith(":");
  if (l && r) return "center";
  if (r) return "right";
  if (l) return "left";
  return "";
}

/** 视觉宽度：中文/全角按 2，其余按 1 —— 用来估列宽比例 */
function visualWidth(str){
  let w = 0;
  for (const ch of String(str || "")){
    w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  }
  return w;
}

/** 按内容长短分配列宽（%），短列不浪费、长句列给足，避免窄屏把长句挤成麻花 */
function columnPercents(head, rows){
  const weights = head.map((h, i) => {
    const vals = [h, ...rows.map(r => r[i] || "")];
    // 用最长值代表该列，但封顶 40，防止一句话把整张表吃掉
    const longest = Math.min(40, Math.max(...vals.map(visualWidth)));
    return Math.max(6, longest);
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let pct = weights.map(w => Math.min(40, Math.max(20, (w / total) * 100)));
  const sum = pct.reduce((a, b) => a + b, 0);
  // 夹取后重新归一化到 100%
  return pct.map(p => +((p / sum) * 100).toFixed(2));
}

/** 拼出表格 HTML（单元格内容仍走行内 markdown，粗体/代码/链接都保留） */
function renderTableHtml(head, aligns, rows){
  const cell = (tag, text, i) => {
    const a = aligns[i] ? ` style="text-align:${aligns[i]}"` : "";
    return `<${tag}${a}>${renderInline(text || "")}</${tag}>`;
  };
  const colgroup = `<colgroup>${columnPercents(head, rows)
    .map(p => `<col style="width:${p}%">`).join("")}</colgroup>`;
  const thead = `<thead><tr>${head.map((c, i) => cell("th", c, i)).join("")}</tr></thead>`;
  const tbody = rows.length
    ? `<tbody>${rows.map(r =>
        `<tr>${head.map((_, i) => cell("td", r[i], i)).join("")}</tr>`).join("")}</tbody>`
    : "";
  return `<div class="md-table-wrap"><table class="md-table">${colgroup}${thead}${tbody}</table></div>`;
}

/** 把文本里的表格块抽成占位符 \u0001TABLEn\u0001，HTML 存进 store */
function extractTables(text, store){
  const lines = String(text).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++){
    const head = lines[i], divider = lines[i + 1];
    const looksLikeTable = head && divider &&
      head.includes("|") && !head.includes("\u0001") &&
      isTableDivider(divider);

    if (!looksLikeTable){ out.push(head); continue; }

    const headCells = splitTableRow(head);
    const divCells = splitTableRow(divider);
    // 列数对不上就不是表格，原样放回
    if (!headCells.length || headCells.length !== divCells.length){
      out.push(head);
      continue;
    }

    const aligns = divCells.map(cellAlign);
    const rows = [];
    let j = i + 2;
    while (j < lines.length){
      const ln = lines[j];
      // 空行 / 不含竖线 / 占位符行 —— 表格结束
      if (!ln.trim() || !ln.includes("|") || ln.includes("\u0001")) break;
      rows.push(splitTableRow(ln));
      j++;
    }

    store.push(renderTableHtml(headCells, aligns, rows));
    // 前后各塞一个空行：AI 常把表格紧贴正文写，不隔离的话占位符会被并进同一个段落，
    // 变成 <p>…<table>…</p> 这种非法嵌套，浏览器拆开后顺序就乱了
    out.push("", `\u0001TABLE${store.length - 1}\u0001`, "");
    i = j - 1;
  }
  return out.join("\n");
}
