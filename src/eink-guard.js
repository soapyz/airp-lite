// eink-guard.js — 墨水屏前置处理（lite 专用，非 module，先于主程序执行）
//
// 只做两件事，都不碰主程序的逻辑：
//
// 1. 主题迁移。store.js 的默认是 "dark"（电脑版合适，彩墨屏上暗底浅字残影最重），
//    老版 lite 还可能残留 data-theme="eink"。这里在 main.js 跑起来之前，把
//    「不是四套合法主题」的情况一次性改成 light，用户手动选过的原样保留。
//    默认只是默认：在外地用普通手机、夜里想切暗色，点顶栏那个按钮就行。
//
// 2. 字号三档。双击左上角 logo 循环「标准 → 大 → 特大」，存 localStorage。
//    手机上没开发者控制台，这是唯一不占界面的入口，别再另加按钮。
(function(){
  var root = document.documentElement;
  var THEMES = ["dark", "dark-teal", "light", "light-grey"];
  var KEYS = ["1", "1.15", "1.3"];
  var LABEL = { "1": "标准", "1.15": "大", "1.3": "特大" };

  // ---- 1. 主题迁移 ----
  try {
    var raw = localStorage.getItem("airp_ui_state");
    var ui = raw ? JSON.parse(raw) : {};
    if (!ui || typeof ui !== "object") ui = {};
    if (THEMES.indexOf(ui.theme) < 0) {
      ui.theme = "light";
      localStorage.setItem("airp_ui_state", JSON.stringify(ui));
    }
    // 主程序启动前先把属性摆对，省得白闪一下
    root.setAttribute("data-theme", ui.theme);
  } catch (e) {
    root.setAttribute("data-theme", "light");
  }

  // ---- 2. 字号三档 ----
  function applyScale(){
    var v = localStorage.getItem("airp_lite_scale") || "1.06";
    root.style.setProperty("--ui-scale", v);
    return v;
  }
  applyScale();

  document.addEventListener("dblclick", function(e){
    var logo = e.target.closest && e.target.closest(".logo");
    if (!logo) return;
    var cur = localStorage.getItem("airp_lite_scale") || "1.06";
    if (cur === "1.06") cur = "1";
    var i = KEYS.indexOf(cur);
    var next = KEYS[(i + 1) % KEYS.length];
    localStorage.setItem("airp_lite_scale", next);
    applyScale();
    // 不依赖 utils.js 的 toast（那时可能还没加载完），就地造一个轻提示
    var tip = document.createElement("div");
    tip.textContent = "字号：" + LABEL[next];
    tip.style.cssText =
      "position:fixed;left:50%;top:12%;transform:translateX(-50%);z-index:400;" +
      "padding:.4rem .8rem;border:2px solid #000;background:#fff;color:#000;" +
      "border-radius:.4rem;font-size:.9rem;pointer-events:none";
    document.body.appendChild(tip);
    setTimeout(function(){ tip.remove(); }, 1200);
  });
})();
