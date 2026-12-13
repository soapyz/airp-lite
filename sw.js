// sw.js — Service Worker（由 build_lite.py 从模板生成，@@ 占位符会被替换）
//
// 设计要点（每一条都是为了不在睡前读小说时坑人）：
//   1. install 用 cache.addAll(整包)：全成功才 install，天然原子 ——
//      绝不会出现"一半新一半旧"的 ESM 错位（那种错在手机上只表现为 xxx is not a function）。
//   2. install 里**不** skipWaiting：新版装好后先待着，等用户点"更新"再接管，
//      绝不打断正在输入的消息。
//   3. 跨域请求（chat/completions）一律直接透传、绝不进缓存 ——
//      API Key 与聊天内容不该留在 Cache Storage 里。

const VERSION = "20261213-8551b64f";
const CACHE = "airp-lite-" + VERSION;
const PRECACHE = [
  "./data/presets/default.json",
  "./data/presets/novel.json",
  "./icons/apple-touch-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./index.html",
  "./manifest.json",
  "./src/agentActions.js",
  "./src/api.js",
  "./src/avatarManager.js",
  "./src/bgm.js",
  "./src/cardLint.js",
  "./src/cardLoader.js",
  "./src/chatArchive.js",
  "./src/chatEngine.js",
  "./src/comfyWorkflow.js",
  "./src/eink-guard.js",
  "./src/imageGen.js",
  "./src/lang.js",
  "./src/loreEngine.js",
  "./src/main.js",
  "./src/markdown.js",
  "./src/presetManager.js",
  "./src/promptBuilder.js",
  "./src/spriteManager.js",
  "./src/store.js",
  "./src/summaryEngine.js",
  "./src/tts.js",
  "./src/ui/aidePanel.js",
  "./src/ui/avatarPanel.js",
  "./src/ui/bgPanel.js",
  "./src/ui/bgmPanel.js",
  "./src/ui/cardEditor.js",
  "./src/ui/cardLintModal.js",
  "./src/ui/cardList.js",
  "./src/ui/chatView.js",
  "./src/ui/comfyImport.js",
  "./src/ui/ctxMeter.js",
  "./src/ui/galleryPanel.js",
  "./src/ui/lorePanel.js",
  "./src/ui/mobilePanel.js",
  "./src/ui/modal.js",
  "./src/ui/notePanel.js",
  "./src/ui/presetPanel.js",
  "./src/ui/qrPanel.js",
  "./src/ui/spritePanel.js",
  "./src/ui/storagePanel.js",
  "./src/ui/storyPanel.js",
  "./src/ui/swipePanel.js",
  "./src/utils.js",
  "./src/webTools.js",
  "./styles/base.css",
  "./styles/components.css",
  "./styles/eink.css",
  "./styles/layout.css",
  "./sw.template.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .catch((e) => {
        // 任何一个文件 404 都会让整次 install 失败 —— 这正是我们要的：
        // 宁可沿用旧版，也不要装出一个跑不起来的新版。
        console.error("[sw] 预缓存失败，保留旧版本", e);
        throw e;
      })
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith("airp-lite-") && k !== CACHE)
          .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  // 非 GET（比如发消息的 POST）和跨域请求一律不碰
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;

  // 页面导航：先走网络（拿到最新 HTML/版本戳），3 秒没回就用缓存的 index
  if (req.mode === "navigate"){
    event.respondWith((async () => {
      try {
        const fresh = await Promise.race([
          fetch(req),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000)),
        ]);
        const cache = await caches.open(CACHE);
        cache.put(req, fresh.clone());
        return fresh;
      } catch {
        const cache = await caches.open(CACHE);
        const hit = await cache.match("./index.html") ||
                    await cache.match(req, { ignoreSearch: true });
        return hit || new Response("离线，且没有缓存页面", { status: 503 });
      }
    })());
    return;
  }

  // 其余静态资源：精确优先 → 网络 → 离线兜底忽略查询串
  //
  // 为什么不直接 cache.match(req, {ignoreSearch:true})：页面导航是网络优先的，
  // 所以"旧 SW + 刚发布的新 index.html"这个组合真的会发生。此时 HTML 里带着
  // 新的 ?v=<新版本> ，一旦忽略查询串就会命中原缓存里的旧 CSS/JS ——
  // 结果是新 HTML 配旧样式（看上去就是布局崩了）。精确匹配能让新 ?v= 直接走网络。
  // 离线下再退回忽略查询串，保证飞行模式仍然能打开（预缓存存的是无查询串的 URL）。
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const exact = await cache.match(req);
    if (exact) return exact;
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok) cache.put(req, fresh.clone());
      return fresh;
    } catch {
      const loose = await cache.match(req, { ignoreSearch: true });
      return loose || new Response("", { status: 504 });
    }
  })());
});
