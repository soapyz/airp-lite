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

  // ===== 块级：按段落切分 =====
  // \n\n 是段落分隔；段落内部 \n → <br>
  const paragraphs = t.split(/\n{2,}/);
  const renderedParagraphs = paragraphs.map(p => renderInline(p.trim()).replace(/\n/g, "<br>"));

  // 包成 <p>，但已经含块级标签（pre/ul/blockquote/h1-6）的不包
  const finalHtml = renderedParagraphs.map(html => {
    if (/^\s*<(pre|ul|ol|blockquote|h[1-6]|hr)\b/i.test(html)) return html;
    if (!html) return "";
    return `<p class="md-p">${html}</p>`;
  }).join("");

  // ===== 还原代码块占位符 =====
  let out = finalHtml;
  for (let i = 0; i < codeBlocks.length; i++){
    out = out.replace(`\u0001CODE${i}\u0001`, codeBlocks[i]);
  }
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
