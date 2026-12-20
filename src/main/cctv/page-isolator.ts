/**
 * **央视直播页「白名单 DOM 隔离」运行时脚本**（在页面里跑，独立编译）。
 *
 * ⚠⚠ **这个文件不能有任何 `import` / `export`**：
 * 它必须被 tsc 编译成一个**纯脚本**（没有 commonjs 的 `exports.` 外壳），
 * 主进程读它的编译产物文本，直接 `webContents.executeJavaScript(source)` 注入。
 *
 * 为什么不用模板字符串拼 JS（阶段 2 之前的做法）：
 *   · 模板字符串里的 `\d`、`\s`、`\n` 会被外层 JS 先吃一遍，
 *     实测出现过 `/\d+/` 变成 `/d+/`（反斜杠被吞）导致解析完全失效；
 *   · 编辑器没有语法检查，拼错了要等真机跑起来才发现；
 *   · 这个文件是 `.ts`，`tsc --noEmit` 会逐行类型检查，单测还能把
 *     **编译产物**丢进 vm 里对着假 DOM 跑 —— 这是最强的防假绿。
 *
 * ── 本轮真机事故（用户截图实锤）与对应的三条修复 ──
 *
 *  **事故 A：隔离看起来"完全没生效"** —— 顶部官网导航、右侧节目单、
 *  「手机访问」二维码全都露在外面。
 *  根因：`collectQualityKeepChains` 为了保住"画质档位"不被兄弟屏蔽，
 *  从档位元素**一路向上回溯了 14 层直到 body**，把整页的公共容器
 *  （`#app` / `#pageWrap` 之类）全加进了 keep 白名单 ——
 *  于是"隐藏非 keep 兄弟"这一步**几乎什么都没隐藏**。
 *  修复（见 ③-c）：画质控件改成**软保留**（`opacity:0 / visibility:hidden /
 *  pointer-events:none`，只保住布局尺寸供程序读档与 `.click()`），
 *  **绝不**把它加入可见白名单；公共容器照旧被硬隐藏（`display:none`）。
 *
 *  **事故 B：`<video>` 仍缩在网页原本的小框里** ——
 *  即便已经 `position:fixed; inset:0; width:100vw; height:100vh`。
 *  根因：真实央视页的祖先容器上常有 `transform` / `filter` / **`will-change`** /
 *  **`contain`** / `perspective` / `clip-path` —— 这些都会让 `position:fixed`
 *  相对该祖先定位（CSS containing block），画面就被困在局部小框里。
 *  旧版只清了 `overflow` 与 `transform` / `filter`，漏了后面几项。
 *  修复（见 ③-b）：沿祖先**一路清到 `<html>` / `<body>`**，
 *  把 `transform/filter/perspective/contain/clip-path/will-change/backdrop-filter`
 *  全部 `none`，`overflow` 全部 `visible`。
 *
 *  **事故 C：护罩挡住画面 / 或根本不黑** ——
 *  护罩的 `video{visibility:hidden}` 与钉死的 `visibility:visible` 谁赢
 *  取决于"内联 important vs 样式表 important"这条细节，顺序错了就是
 *  "隔离成功但黑屏"。
 *  修复（见 ⑥）：**先钉 video，再撤护罩**；护罩只负责"还没找到画面时一律黑"。
 *
 * 三层隔离：
 *   ① **网络层**：主进程 `session.webRequest.onBeforeRequest` 拦浮窗/统计脚本（network-filter.ts）；
 *   ② **DOM 白名单手术**：主链 + 逐层兄弟硬隐藏 + 软保留画质控件；
 *   ③ **MutationObserver + 前 10 秒每 500ms 复检**：播放器初始化重绘后立刻再压一次。
 *
 * 对外只暴露一个对象：`window.__SBX__`。
 */

/* eslint-disable */
(function () {
  'use strict';

  /** 已注入标记：重复注入时直接退出（页面内可能被调用多次） */
  var W = window as any;
  if (W.__SBX__ && W.__SBX__.version === 1) {
    // 已经注入了：只补一次 isolate（页面可能已经变了）
    try { W.__SBX__.isolate(); } catch (e) { /* ignore */ }
    return;
  }

  /* ============================================================
     常量
     ============================================================ */

  /** 打在白名单节点上的标记属性 */
  var KEEP_ATTR = 'data-sbx-keep';
  /** 打在"软保留"节点上的标记属性（保布局但不可见） */
  var SOFT_ATTR = 'data-sbx-soft';

  /** 硬隐藏四件套（`!important` 一个都不能少，官网很多规则也带 important） */
  var HIDE_CSS = {
    display: 'none',
    visibility: 'hidden',
    pointerEvents: 'none',
    opacity: '0'
  };

  /** `<video>` 的钉死样式（逐条 setProperty important，避免被官网内联样式盖掉） */
  var VIDEO_CSS: Array<[string, string]> = [
    ['position', 'fixed'],
    ['inset', '0'],
    ['top', '0'],
    ['left', '0'],
    ['right', '0'],
    ['bottom', '0'],
    ['width', '100vw'],
    ['height', '100vh'],
    ['max-width', 'none'],
    ['max-height', 'none'],
    ['min-width', '0'],
    ['min-height', '0'],
    ['object-fit', 'contain'],
    ['object-position', 'center center'],
    ['background', '#000'],
    ['z-index', '2147483647'],
    ['margin', '0'],
    ['padding', '0'],
    ['border', '0'],
    ['transform', 'none'],
    ['filter', 'none'],
    ['visibility', 'visible'],
    ['opacity', '1'],
    ['pointer-events', 'auto'],
    /**
     * ⚠ **`display:block` 是"直播卡首帧"的真根因**（真机验收实锤）。
     *
     * 央视真实直播页的 `<video id="h5player_player">` 初始是
     * `display:none`（播放器在"待激活"状态下把自己藏起来）。实测：
     *   readyState=0 / networkState=0 / videoWidth=0 / rect 0×0，
     * 而 m3u8 与 `.ts` 请求**全是 200** —— 分片在下，但播放器没初始化 MSE。
     *
     * 上面这一串属性几乎覆盖了所有可见性维度，**唯独漏了 `display`**：
     * `pinVideo()` 把 position/inset/z-index 都设好了，元素依然 `display:none`，
     * 不参与布局、不解码。而 `forceRevealIfPlaying()` 虽然设了 display:block，
     * 判据却是"已经有帧（readyState>=2 / videoWidth>0）"——
     * 在 display:none 下这个条件永远不成立，形成**死锁**。
     */
    ['display', 'block']
  ];

  /**
   * **祖先必须被清零的约束属性**（这是"画面困在小框里"的完整清单）。
   *
   * 每一个都会创建新的 containing block 或裁剪上下文，让 `position:fixed`
   * 不再是"相对视口"：
   *   · `transform` / `will-change:transform` / `translate` / `scale` / `rotate`
   *   · `filter` / `backdrop-filter`
   *   · `perspective`
   *   · `contain: layout|paint|strict|content`（现代央视页大量使用）
   *   · `clip-path`
   *   · `overflow: hidden`（裁剪）
   */
  var ANCESTOR_RESET: Array<[string, string]> = [
    ['transform', 'none'],
    ['transform-style', 'flat'],
    ['translate', 'none'],
    ['scale', 'none'],
    ['rotate', 'none'],
    ['will-change', 'auto'],
    ['filter', 'none'],
    ['backdrop-filter', 'none'],
    ['perspective', 'none'],
    ['perspective-origin', '50% 50%'],
    ['contain', 'none'],
    ['container-type', 'normal'],
    ['clip-path', 'none'],
    ['mask', 'none'],
    ['mask-image', 'none'],
    ['overflow', 'visible'],
    ['overflow-x', 'visible'],
    ['overflow-y', 'visible'],
    ['max-width', 'none'],
    ['max-height', 'none'],
    ['inset', 'auto'],
    ['z-index', 'auto'],
    ['opacity', '1'],
    ['visibility', 'visible'],
    ['isolation', 'auto'],
    ['mix-blend-mode', 'normal']
  ];

  /* ============================================================
     ⓪ 黑底护罩（**铁律：先黑屏，不露网页**）
     ------------------------------------------------------------
     用户实测踩到的坑：央视检测到非标准 UA / 被拦了引导脚本时，会把
     `/live/cctv1/` 302 到门户首页 `tv.cctv.com`，于是整张门户网页
     （Banner + 导航栏）就直接显示在播放位里。

     护罩规则：
       · `html, body` 强制黑底 + 隐藏滚动；
       · `body` 的**所有后代**先 `visibility: hidden`；
       · 只有真正定位到 `<video>` 并**完成钉死之后**才撤掉护罩
         （顺序见 ⑥ —— 先钉后撤，反过来就是"隔离成功但黑屏"）。
     ============================================================ */

  /** 护罩样式元素 id（只在文档里插一个） */
  var SHIELD_ID = '__sbx_shield';

  /** 护罩开启标记：定位到 video 并钉好之前一直是 true */
  var shieldOn = true;

  function ensureShield(doc: Document): void {
    var head = doc.head || doc.documentElement;
    if (!head) return;
    if (doc.getElementById(SHIELD_ID)) return;
    var st = doc.createElement('style');
    st.id = SHIELD_ID;
    st.textContent =
      'html,body{background:#000 !important;overflow:hidden !important;margin:0 !important;padding:0 !important;}' +
      /**
       * **连一条白边滚动条都不许露**。
       *
       * 用户实测：画面最底边有一条刺眼的**亮白色横向滚动条**
       * （官网给 body 撑出了水平溢出，Chromium 画了一条浅色滚动槽）。
       * 三条一起上：`overflow:hidden` 防溢出、`scrollbar-width:none`（Firefox 口径）、
       * `::-webkit-scrollbar{display:none}`（Chromium 口径，真正生效的是这条）。
       */
      'html,body{width:100vw !important;height:100vh !important;' +
      'max-width:100vw !important;max-height:100vh !important;scrollbar-width:none !important;}' +
      '::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}' +
      '::-webkit-scrollbar-thumb,::-webkit-scrollbar-track{display:none !important;}' +
      'body *{visibility:hidden !important;}';
    try { head.appendChild(st); } catch (e) { /* ignore */ }
  }

  /**
   * **整页无滚动条**（护罩撤掉之后依然要保住）。
   *
   * 护罩只活到"确认有 video"那一刻，之后靠这条独立注入的样式压住：
   * 官网给 body 撑出的水平溢出会在画面底边画出**一条亮白色横向滚动条**，
   * 用户实测刺眼（截图实锤）。三口径一起上才彻底：
   *   · `overflow:hidden` —— 掐掉溢出本身；
   *   · `scrollbar-width:none` —— 标准属性（Chromium 121+ 也认）；
   *   · `::-webkit-scrollbar{display:none}` —— 老 Chromium 真正生效的那条。
   */
  var NOSCROLL_ID = '__sbx_noscroll';

  function ensureNoScroll(doc: Document): void {
    var head = doc.head || doc.documentElement;
    if (!head) return;
    if (doc.getElementById(NOSCROLL_ID)) return;
    var st = doc.createElement('style');
    st.id = NOSCROLL_ID;
    st.textContent =
      'html,body{overflow:hidden !important;width:100vw !important;height:100vh !important;' +
      'max-width:100vw !important;max-height:100vh !important;margin:0 !important;padding:0 !important;' +
      'scrollbar-width:none !important;}' +
      '::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}' +
      '::-webkit-scrollbar-thumb,::-webkit-scrollbar-track,::-webkit-scrollbar-corner{display:none !important;}' +
      /* 保留下来的容器也不许横向撑出视口 */
      'body *{max-width:100vw !important;}';
    try { head.appendChild(st); } catch (e) { /* ignore */ }
  }

  /** 撤掉护罩（只在成功钉死 video 之后调用） */
  function liftShield(doc: Document): void {
    if (!shieldOn) return;
    shieldOn = false;
    var st = doc.getElementById(SHIELD_ID);
    if (st && st.parentNode) {
      try { st.parentNode.removeChild(st); } catch (e) { /* ignore */ }
    }
    /**
     * 护罩走了，但"无滚动条"必须留下 —— 换一条独立样式接棒。
     * （护罩里的滚动条规则随护罩一起被删掉了，不补这一手就会重新冒出白条。）
     */
    ensureNoScroll(doc);
    // 兜底：即使样式元素被官网抢走了，也把 body 的黑底与 overflow 保持住
    try {
      doc.documentElement.style.background = '#000';
      if (doc.body) {
        doc.body.style.background = '#000';
        doc.body.style.overflow = 'hidden';
      }
    } catch (e) { /* ignore */ }
  }

  /* ============================================================
     画质词表
     ============================================================ */

  /**
   * 画质标签词表（**按清晰度从高到低**）。
   * `height` 用于「最高清」判定；词表顺序用于同高度时的稳定排序。
   */
  var QUALITY_WORDS: Array<{ re: RegExp; label: string; height: number }> = [
    { re: /(4K|超高清|UHD)/i, label: '4K', height: 2160 },
    { re: /(蓝光|蓝光1080|BD)/i, label: '蓝光', height: 1080 },
    { re: /(1080P?|全高清|FHD)/i, label: '1080P', height: 1080 },
    { re: /(超清|720P?|高清720)/i, label: '超清', height: 720 },
    { re: /(高清|540P?)/i, label: '高清', height: 540 },
    { re: /(标清|流畅|480P?|360P?)/i, label: '标清', height: 360 }
  ];

  /** 需要登录的文案/类名特征 */
  var LOGIN_HINTS = /(登录|登入|VIP|vip|会员|尊享|开通)/;

  /** 选中态特征（类名） */
  var ACTIVE_HINTS = /(active|current|selected|checked|cur|on|choose)/i;

  /** 画质开关文案 */
  var QUALITY_TOGGLE = /(画质|清晰度|quality)/i;

  /* ============================================================
     小工具
     ============================================================ */

  /** **硬隐藏**：彻底消失，不占位（官网导航、节目单、二维码走这条） */
  function forceHide(el: HTMLElement | null): void {
    if (!el || !el.style) return;
    try {
      setImportant(el, 'display', HIDE_CSS.display);
      setImportant(el, 'visibility', HIDE_CSS.visibility);
      setImportant(el, 'pointer-events', HIDE_CSS.pointerEvents);
      setImportant(el, 'opacity', HIDE_CSS.opacity);
    } catch (e) { /* ignore */ }
  }

  /**
   * **软保留**：看不见，但**布局尺寸保留**。
   *
   * 这是画质档位唯一合法的保留方式：
   *   · 用户看不见任何官网控制条（`opacity:0` + `visibility:hidden`）；
   *   · 但 `clientWidth/clientHeight` 仍然是真实值 → `readQualities` 能读到档位；
   *   · `.click()` 不受 `pointer-events:none` 影响 → 程序化切档照常工作。
   * 绝对不能改成 `display:none` —— 那样尺寸变 0，档位就全"消失"了。
   */
  function softHide(el: HTMLElement | null): void {
    if (!el || !el.style) return;
    try {
      setImportant(el, 'visibility', 'hidden');
      setImportant(el, 'pointer-events', 'none');
      setImportant(el, 'opacity', '0');
      if (!el.hasAttribute(SOFT_ATTR)) el.setAttribute(SOFT_ATTR, '1');
    } catch (e) { /* ignore */ }
  }

  function setImportant(el: HTMLElement, prop: string, value: string): void {
    try {
      var st = el.style;
      if (st && typeof st.getPropertyValue === 'function') {
        var cur = st.getPropertyValue(prop);
        /** 浏览器会把 0 归一成 0px、#000 归一成 rgb(0, 0, 0)，比对时按等价处理 */
        var same = cur === value
          || (value === '0' && cur === '0px')
          || (value === '#000' && cur === 'rgb(0, 0, 0)');
        var prioOk = typeof st.getPropertyPriority !== 'function' || st.getPropertyPriority(prop) === 'important';
        if (same && prioOk) return;
      }
      st.setProperty(prop, value, 'important');
    } catch (e) { /* ignore */ }
  }

  /** 元素可见面积（不可见返回 0） */
  function areaOf(el: Element): number {
    var w = (el as HTMLElement).clientWidth || 0;
    var h = (el as HTMLElement).clientHeight || 0;
    return w > 0 && h > 0 ? w * h : 0;
  }

  /* ============================================================
     ① 找主 `<video>`（以及 iframe 兜底）
     ============================================================ */

  /**
   * 找主 `<video>`（v4.2.7）：**严格优先正在解码推进的那个**，再看面积。
   *
   * 央视页面可能同时挂多个 `<video>`（占位/预加载/广告/小窗）。
   * 旧版只按面积取最大 —— 一旦大的是 `paused` 且无帧的占位元素，
   * 它会被钉成 `z-index:2147483647; background:#000` 盖住真正在播的小画面，
   * 底栏读到 videoWidth 但屏幕纯黑。现在按三级优先：
   *   ② `readyState>=2 && videoWidth>0 && !paused`（正在解码推进）
   *   ① `readyState>=2 || videoWidth>0`（有帧）
   *   ⓪ 其余占位元素（首次布局前兜底）
   * 同级内再按布局面积从大到小选。
   */
  function findMainVideo(doc: Document): HTMLVideoElement | null {
    var list = doc.querySelectorAll('video');
    var best: HTMLVideoElement | null = null;
    var bestScore = -1;
    var bestArea = -1;
    for (var i = 0; i < list.length; i++) {
      var v = list[i] as HTMLVideoElement;
      var score = 0;
      try {
        var hasFrame = v.readyState >= 2 || (v.videoWidth || 0) > 0;
        if (hasFrame) score = 1;
        if (hasFrame && (v.videoWidth || 0) > 0 && !v.paused) score = 2;
      } catch (e) { score = 0; }
      var a = areaOf(v);
      if (a <= 0) a = (v.videoWidth || 0) * (v.videoHeight || 0);
      if (a <= 0) a = 1;
      if (score > bestScore || (score === bestScore && a > bestArea)) {
        bestScore = score; bestArea = a; best = v;
      }
    }
    return best;
  }

  /**
   * 兜底：主框架里没有 `<video>` 时，找面积最大的 iframe 当"画面"。
   *
   * 真实央视部分频道把播放器放在 iframe 里。主进程会额外往子帧注入本脚本，
   * 这里只要把那个 iframe 自身钉满视口，子帧里的 video 就跟着满屏了。
   */
  function findMainFrameEl(doc: Document): HTMLElement | null {
    var list = doc.querySelectorAll('iframe');
    var best: HTMLElement | null = null;
    var bestArea = -1;
    for (var i = 0; i < list.length; i++) {
      var f = list[i] as HTMLElement;
      var a = areaOf(f);
      if (a <= 0) a = 1;
      var src = '';
      try { src = (f as HTMLIFrameElement).src || ''; } catch (e) { src = ''; }
      if (!src) continue;
      if (a > bestArea) { bestArea = a; best = f; }
    }
    return best;
  }

  /* ============================================================
     ② 祖先链
     ============================================================ */

  /** 从 video 回溯到 body，收集祖先链（含 video 自己，不含 body 之外） */
  function collectChain(video: HTMLElement, doc: Document): HTMLElement[] {
    var chain: HTMLElement[] = [];
    var cur: HTMLElement | null = video;
    while (cur && cur !== doc.documentElement) {
      chain.push(cur);
      if (cur === doc.body) break;
      cur = cur.parentElement;
    }
    return chain;
  }

  /** 给白名单节点打标记 */
  function markChain(chain: HTMLElement[]): void {
    for (var i = 0; i < chain.length; i++) {
      try {
        if (!chain[i].hasAttribute(KEEP_ATTR)) chain[i].setAttribute(KEEP_ATTR, '1');
      } catch (e) { /* ignore */ }
    }
  }

  /**
   * **每一层祖先的所有非白名单兄弟节点**全部处理。
   *
   * 分类规则（这是本轮最重要的修复）：
   *   · 在 keep 链上 → 留；
   *   · 子树里**含画质控件**（`qPath` 命中）→ **软保留**（看不见但保布局）；
   *   · 命中"垃圾特征"（二维码 / 导航 / 节目单 / 推荐…）→ **硬隐藏**；
   *   · 其余 → **硬隐藏**。
   *
   * 旧版把画质控件的祖先链**并进 keep**，一路回溯到 body 级公共容器，
   * 结果整页都没被隐藏 —— 用户看到的"隔离完全没生效"就是这么来的。
   */
  function hideNonKeepSiblings(chain: HTMLElement[], keep: Set<Element>, qPath: Set<Element>, doc: Document): {
    hidden: number; soft: number;
  } {
    var hidden = 0;
    var soft = 0;
    var visited = new Set<Element>();
    /**
     * **video 的真实祖先集合**：无论 chain 怎么算，这些节点**绝不许被隐藏**。
     *
     * 真机事故（`#player` 与整条祖先链一直是 `visibility:hidden`）：
     * `keep` 来自 `collectChain(video)`，一旦播放器在隔离之后重建了 DOM
     * （央视控制条/播放器会重绘），chain 就与新的祖先链脱节 ——
     * 于是 `hideNonKeepSiblings` 把**播放器自己的容器**当成"非白名单兄弟"
     * 硬隐藏掉。后果不是黑块，而是**整个播放器不可见 → MSE 挂起 →
     * 永远 readyState=0**（m3u8 与 .ts 全是 200，分片在下但解不出来）。
     *
     * 这里每一轮都重新算一遍祖先集合，比依赖上一轮算出的 chain 稳得多。
     */
    var ancestors = new Set<Element>();
    try {
      var vid = findMainVideo(doc);
      if (vid) {
        ancestors.add(vid);
        var up: Element | null = vid.parentElement;
        var guard = 0;
        while (up && guard++ < 64) {
          ancestors.add(up);
          up = up.parentElement;
        }
      }
    } catch (e) { /* ignore */ }
    for (var i = 0; i < chain.length; i++) {
      var node = chain[i];
      var parent = node.parentElement;
      if (!parent) continue;
      var kids = parent.children;
      for (var k = 0; k < kids.length; k++) {
        var sib = kids[k] as HTMLElement;
        if (keep.has(sib)) continue;              // 在祖先链上：留
        if (ancestors.has(sib)) continue;         // video 的真实祖先：**绝不动**
        if (sib.hasAttribute(KEEP_ATTR)) continue; // 已标记：留
        if (visited.has(sib)) continue;
        visited.add(sib);
        if (qPath.has(sib)) {
          /**
           * ⚠ 画质控件所在容器：**软保留**。
           * 绝不并入可见白名单（那会把公共容器一起放出来），
           * 也绝不硬隐藏（尺寸变 0 就读不到档位）。
           */
          softHide(sib);
          soft++;
        } else {
          forceHide(sib);
          hidden++;
        }
      }
    }
    void doc;
    return { hidden: hidden, soft: soft };
  }

  /**
   * 所有**不在白名单里**的 `position: fixed / sticky` 浮层全部硬隐藏。
   * 二维码浮窗、悬浮工具栏、弹幕层、推荐浮层基本都是 fixed/sticky。
   */
  function hideFloatingOverlays(keep: Set<Element>, qPath: Set<Element>, doc: Document): number {
    var all = doc.querySelectorAll('*');
    var hidden = 0;
    /** 预先定位主 video 一次，避免在全树循环内反复执行 querySelectorAll('video') */
    var mainVid = findMainVideo(doc);
    var win = doc.defaultView || window;
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      if (keep.has(el)) continue;
      if (qPath.has(el)) continue;           // 画质控件容器交给软保留
      if (el.hasAttribute(KEEP_ATTR)) continue;
      var pos = '';
      try { pos = win.getComputedStyle(el).position; } catch (e) { pos = ''; }
      if (!pos) pos = el.style && el.style.position ? el.style.position : '';
      if (pos === 'fixed' || pos === 'sticky') {
        try {
          if (el.tagName === 'VIDEO') continue;
          if (mainVid && (el === mainVid || (el.contains && el.contains(mainVid)))) continue;
          if (el.querySelector && el.querySelector('video')) continue;
        } catch (e) { /* ignore */ }
        forceHide(el);
        hidden++;
      }
    }
    return hidden;
  }

  /**
   * **找到"播放器容器"** —— 画质扫描的**唯一合法范围**。
   *
   * ⚠⚠ 这是"720P 被错标成 4K"的**真根因**：
   * 旧实现用 `doc.querySelectorAll(...)` 扫**整页**，
   * 于是央视官网顶栏导航里的「4K（4K专区）」链接被当成一个画质档位收进列表，
   * `autoUpgrade()` 还"按高度排序取最高"把它选中并**真的点了下去** ——
   * runtime.log 里 `自动升档 → 4K` 紧跟一条
   * `⚠ 被重定向离开直播页：https://tv.cctv.com/4K/index.shtml` 就是铁证：
   * 我们点的是"4K 专区"这个**站外跳转链接**，页面直接被导航走了。
   *
   * 现在的规则：
   *   ① 以 `<video>` 为起点向上找，取**最近的**、包含"控件特征"的容器
   *      （`controls` 类名 / 有多个按钮 / 有自己的尺寸且不是 body）；
   *   ② 兜底限深 5 层；再兜底用 `video.parentElement`；
   *   ③ 后续所有扫描都在这个容器**内部**做，
   *      并且显式跳过 `<header> / <nav> / <footer>` 及其后代；
   *   ④ **任何 `<a href>` 一律不参评**（档位是按钮/div，不是站外链接）。
   */
  /**
   * 播放器容器的类名/ID 特征。
   *
   * ⚠ **刻意不包含裸的 `video`**：真实页面里 `<video>` 的直接父级常常叫
   * `video-holder` / `video-box` —— 那只是"装画面的盒子"，画质控制条往往是
   * 它**兄弟**（一起放在 `.player-wrap` 里）。把 `holder` 当成 playerRoot
   * 会把控制条排除在外，结果一条档位都读不到。
   */
  var PLAYER_HINT = /(player|dplayer|prism|live-?wrap|play-?box|media-?wrap|播放器|控制条)/i;

  function findPlayerRoot(video: HTMLElement, doc: Document): HTMLElement {
    var cur: HTMLElement | null = video.parentElement;
    var best: HTMLElement | null = null;
    for (var depth = 0; cur && cur !== doc.documentElement && depth < 6; depth++) {
      /** 命中播放器类名 → 直接认定 */
      var cls = String(cur.className || '') + ' ' + String(cur.id || '');
      if (PLAYER_HINT.test(cls)) { best = cur; break; }
      /**
       * 结构特征：容器里已经有 2 个以上 `<button>`，
       * 说明这是控制条所在的层级（比裸 holder 更靠上、又不到 body）。
       */
      try {
        if (cur.querySelectorAll('button').length >= 2) { best = cur; break; }
      } catch (e) { /* ignore */ }
      cur = cur.parentElement;
    }
    if (best) return best;
    return video.parentElement || video;
  }

  /** 元素是否位于 `<header>/<nav>/<footer>` 内（官网导航区，绝不能拿来当画质档位） */
  function insideChrome(el: HTMLElement): boolean {
    var cur: HTMLElement | null = el;
    for (var i = 0; cur && i < 12; i++) {
      var tag = cur.tagName;
      if (tag === 'HEADER' || tag === 'NAV' || tag === 'FOOTER') return true;
      var cls = String(cur.className || '');
      if (/(^|[\s-])(nav|navbar|nav-bar|header|topbar|top-bar|breadcrumb|footer|menu-bar)([\s-]|$)/i.test(cls)) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  /**
   * 「画质候选」判定（**唯一入口**，避免各处规则漂移）。
   *
   * 返回 false 的元素绝不会出现在档位列表里：
   *   · 在任何 `<header>/<nav>/<footer>` 内；
   *   · 是 `<a href>`（站外跳转链接 —— 「4K 专区」就是这种）；
   *   · 在播放器容器之外。
   */
  function isQualityCandidate(el: HTMLElement, playerRoot: HTMLElement): boolean {
    if (!playerRoot.contains(el)) return false;
    if (insideChrome(el)) return false;
    /** `<a>` 带 href = 站外/站内跳转链接，不是画质档位 */
    if (el.tagName === 'A' && el.hasAttribute('href')) return false;
    /** 祖先里有带 href 的 `<a>` 也一样 */
    try {
      if (el.closest && el.closest('a[href]')) return false;
    } catch (e) { /* ignore */ }
    return true;
  }

  /** `<video>` 本体钉满视口（21 条属性逐条 important） */
  function pinVideo(video: HTMLElement): void {
    for (var i = 0; i < VIDEO_CSS.length; i++) {
      setImportant(video, VIDEO_CSS[i][0], VIDEO_CSS[i][1]);
    }
    /**
     * 有些播放器把尺寸写在 attribute 上（`width="640" height="360"`），
     * CSS 优先级够，但属性会让某些浏览器回退 → 顺手清掉。
     */
    try {
      if (video.hasAttribute('width')) video.removeAttribute('width');
      if (video.hasAttribute('height')) video.removeAttribute('height');
    } catch (e) { /* ignore */ }
  }

  /**
   * **沿祖先一路清零约束属性，直到 `<html>`**（本轮事故 B 的修复）。
   *
   * 只清到 `body` 不够：`<html>` / `<body>` 上的 `transform` / `contain`
   * 同样会劫持 `position:fixed` 的 containing block。
   */
  function freeAncestors(chain: HTMLElement[], doc: Document): void {
    var isRoot = function (el: HTMLElement): boolean {
      return el === doc.body || el === (doc.documentElement as unknown as HTMLElement);
    };
    var resetEl = function (el: HTMLElement): void {
      var root = isRoot(el);
      for (var p = 0; p < ANCESTOR_RESET.length; p++) {
        var prop = ANCESTOR_RESET[p][0];
        /** html/body 保持 overflow:hidden（与 ensureNoScroll 一致，不冒白滚动条）；中间祖先照常放开 overflow:visible */
        if (root && (prop === 'overflow' || prop === 'overflow-x' || prop === 'overflow-y')) continue;
        setImportant(el, prop, ANCESTOR_RESET[p][1]);
      }
    };
    for (var i = 0; i < chain.length; i++) resetEl(chain[i]);
    if (doc.body) resetEl(doc.body);
    if (doc.documentElement) resetEl(doc.documentElement as HTMLElement);
  }

  /**
   * **有画面就必须露出来**（保险丝）。
   *
   * 只要 `<video>` 的 `readyState >= 2`（有当前帧）或 `videoWidth > 0`（解出了尺寸），
   * 就把 video 自己与整条祖先链**强制**设成可见：
   *   `visibility: visible / opacity: 1 / display: block`（video 自己）。
   *
   * 为什么需要这条独立于 `isolate()`：真实央视页的 DOM 结构千变万化，
   * 任何一步扫描/清理出错都可能留下一个不可见的祖先，
   * 而"有流却纯黑"是用户最不能接受的状态。这里**不依赖任何扫描结果**，
   * 只看视频自己有没有帧 —— 有帧就一定让它可见。
   */
  function forceRevealIfPlaying(doc: Document): boolean {
    var v = findMainVideo(doc);
    if (!v) return false;
    var playing = (v.videoWidth > 0) || (v.readyState >= 2);
    /**
     * ⚠ **不再因为"还没有帧"就跳过**（这是卡首帧的死锁修复）。
     *
     * 旧逻辑：没有帧 → 提前 return → 祖先保持 `visibility:hidden`
     * → Chromium 认为播放器不可见 → **挂起媒体管线**
     * （实测 `networkState` 从 2 掉回 0，m3u8 与 `.ts` 都 200 但 readyState 永远 0）
     * → 永远没有帧。自锁。
     *
     * 现在：**无论有没有帧，先把 video 与整条祖先链摆成可见**，
     * 让播放器有正常的布局与合成上下文；有帧时再多做一步强制 video 可见。
     */
    if (!playing) {
      /** 没帧也要把链放出来（否则 MSE 初始化会被"不可见"掐死） */
      var chain0 = collectChain(v, doc);
      for (var j = 0; j < chain0.length; j++) {
        setImportant(chain0[j], 'visibility', 'visible');
        setImportant(chain0[j], 'opacity', '1');
      }
      try {
        if (doc.body) { setImportant(doc.body, 'visibility', 'visible'); setImportant(doc.body, 'opacity', '1'); }
        if (doc.documentElement) {
          setImportant(doc.documentElement as HTMLElement, 'visibility', 'visible');
          setImportant(doc.documentElement as HTMLElement, 'opacity', '1');
        }
      } catch (e) { /* ignore */ }
      return false;
    }
    /** video 自己：三件套 + 钉死样式（顺序：先钉再强制可见） */
    pinVideo(v);
    setImportant(v, 'visibility', 'visible');
    setImportant(v, 'opacity', '1');
    setImportant(v, 'display', 'block');
    /** 整条祖先链：只要不挡住子元素可见性即可 */
    var chain = collectChain(v, doc);
    for (var i = 0; i < chain.length; i++) {
      var el = chain[i];
      if (el === v) continue;
      setImportant(el, 'visibility', 'visible');
      setImportant(el, 'opacity', '1');
      /** 祖先不强制 display:block（有些是 flex/grid，改了会破坏布局） */
    }
    /** html / body 也放开 */
    try {
      if (doc.documentElement) {
        setImportant(doc.documentElement as HTMLElement, 'visibility', 'visible');
        setImportant(doc.documentElement as HTMLElement, 'opacity', '1');
        /** 有画面时同样不许出现滚动条（护罩撤掉后这条仍然生效） */
        setImportant(doc.documentElement as HTMLElement, 'overflow', 'hidden');
        setImportant(doc.documentElement as HTMLElement, 'height', '100vh');
        setImportant(doc.documentElement as HTMLElement, 'width', '100vw');
      }
      if (doc.body) {
        setImportant(doc.body, 'visibility', 'visible');
        setImportant(doc.body, 'opacity', '1');
        setImportant(doc.body, 'overflow', 'hidden');
        setImportant(doc.body, 'height', '100vh');
        setImportant(doc.body, 'width', '100vw');
        setImportant(doc.body, 'margin', '0');
        setImportant(doc.body, 'padding', '0');
      }
    } catch (e) { /* ignore */ }
    return true;
  }

  /* ============================================================
     ⑥.5 自动起播踢活 + 首帧冻结自愈
     ------------------------------------------------------------
     真机事故：进直播页自动播第一台（CCTV-1）时，底栏已经显示 1280×720
     （说明元数据解出来了），但画面定格在第一帧黑蓝块不动；
     手动点别的台就正常 —— 因为手动点击带来了"用户手势"。

     也就是说：无手势起播时播放器被 Chromium / 官网逻辑停在首帧。
     `webPreferences.autoplayPolicy` 管不到央视播放器**自己新建的**
     `<video>` / MSE，所以必须在这里补两件事：
      ① 主动 `play()`：paused 且不是用户暂停就踢一脚；
         被"非静音需要手势"拒绝时短暂 muted 起播再恢复；
      ② 首帧冻结自愈：`readyState>=2` 但 `currentTime` 2.5s 纹丝不动，
         再踢一次（必要时点播放器自己的播放按钮）。

     ⚠ 必须区分「用户自己按了暂停」与「被卡住」：`userPaused` 一旦置位
       就不再自动起播 —— 否则用户暂停后画面自己动起来，那是更严重的 bug。
     ============================================================ */

  /** 用户主动暂停（显式控制或近期交互触发，避免一次全屏双击永久锁死自愈） */
  var userPaused = false;
  var kickTries = 0;
  var lastTime = 0;
  var lastProgressAt = 0;
  var healTimer: ReturnType<typeof setInterval> | null = null;
  var lastGestureAt = 0;
  var lastDblAt = 0;

  try {
    var markGesture = function (e: Event): void {
      var t = e && (e.target as HTMLElement | null);
      /** 仅控件交互或键盘操作记录近期手势，避免在 video 画面上双击全屏误触发「用户暂停」 */
      if (e.type === 'pointerdown' && t && t.tagName === 'VIDEO') return;
      lastGestureAt = Date.now();
    };
    document.addEventListener('pointerdown', markGesture, true);
    document.addEventListener('keydown', markGesture, true);
    document.addEventListener('dblclick', function () { lastDblAt = Date.now(); }, true);
  } catch (e) { /* ignore */ }

  /**
   * 踢一脚播放。先普通 `play()`；被拒（NotAllowedError）就临时静音再试，
   * 成功后把静音恢复原样 —— 用户不会听到"先静音"的副作用。
   */
  function kickPlay(v: HTMLVideoElement, why: string): void {
    if (userPaused || !v.paused) return;
    void why;
    try {
      var p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () {
          try {
            var wasMuted = v.muted;
            v.muted = true;
            var p2 = v.play();
            if (p2 && typeof p2.then === 'function') {
              p2.then(function () {
                try { v.muted = wasMuted; } catch (e) { /* ignore */ }
              }).catch(function () { /* 交给首帧自愈再试 */ });
            }
          } catch (e) { /* ignore */ }
        });
      }
    } catch (e) { /* ignore */ }
  }

  /**
   * 首帧冻结自愈。
   *
   * 2.5s 是实测窗口：正常起播在这个时间内一定有推进；
   * "被策略卡住"会一直停在 0（或某个固定值）。
   */
  function startHealWatch(doc: Document): void {
    if (healTimer !== null) return;
    healTimer = setInterval(function () {
      var v = findMainVideo(doc);
      if (!v) { lastProgressAt = 0; return; }
      /**
       * **每次心跳都采样一次静默卡死**（v3.2.0）。
       * `detectSilentStall` 内部有 12 秒时间门槛，靠这个定时器推进；
       * 一旦判定成立就写进 `lastStats`，主进程的 `live:embedDiag` 立刻能读到。
       */
      try {
        var st = detectSilentStall(doc);
        if (st.stalled) {
          lastStats.restricted = true;
          lastStats.restrictionText = st.text;
        }
      } catch (e) { /* */ }
      var now = Date.now();
      /** 仅在近期有真实控件/键盘交互（且非双击全屏）时，才把自发 paused 记为「用户暂停」 */
      var recentGesture = lastGestureAt > 0 && (now - lastGestureAt) < 1500 && (now - lastDblAt) > 1500;
      if (v.paused && recentGesture && !userPaused && kickTries === 0) {
        userPaused = true;
      }
      if (v.paused) {
        if (!userPaused) kickPlay(v, 'paused');
        lastProgressAt = 0;
        lastTime = v.currentTime;
        return;
      }
      if (v.currentTime > lastTime + 0.02) {
        lastTime = v.currentTime;
        lastProgressAt = now;
        kickTries = 0;
        return;
      }
      if (lastProgressAt === 0) { lastProgressAt = now; return; }
      if (now - lastProgressAt >= 2500 && kickTries < 4 && !userPaused) {
        kickTries++;
        lastProgressAt = now;
        try {
          kickPlay(v, 'frozen');
          /** 有些播放器只认自己 DOM 里的播放按钮 */
          var btn = doc.querySelector(
            '.vjs-big-play-button, .prism-big-play-btn, [class*="play-btn"], [class*="playBtn"], [aria-label*="播放"]'
          ) as HTMLElement | null;
          if (btn && kickTries >= 2) { try { btn.click(); } catch (e) { /* ignore */ } }
        } catch (e) { /* ignore */ }
      }
    }, 500);
  }

  /* ============================================================
     ④ 画质识别
     ============================================================ */

  interface QualityLike {
    id: string;
    label: string;
    height: number;
    requiresLogin: boolean;
    selected: boolean;
    /** 内部用：真实要点的元素 */
    _el?: HTMLElement;
  }

  function classifyLabel(text: string): { label: string; height: number } | null {
    var t = (text || '').trim();
    if (!t || t.length > 12) return null;
    for (var i = 0; i < QUALITY_WORDS.length; i++) {
      var w = QUALITY_WORDS[i];
      if (w.re.test(t)) return { label: w.label, height: w.height };
    }
    return null;
  }

  function isActiveEl(el: HTMLElement): boolean {
    try {
      if (el.getAttribute('aria-selected') === 'true') return true;
      if (el.getAttribute('aria-checked') === 'true') return true;
      if (el.classList && el.classList.length) {
        for (var i = 0; i < el.classList.length; i++) {
          if (ACTIVE_HINTS.test(el.classList[i])) return true;
        }
      }
      var d = el.getAttribute('data-status') || el.getAttribute('data-selected') || '';
      if (/^(1|true|on|selected|active)$/i.test(d)) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function hasLockOrVip(el: HTMLElement): boolean {
    try {
      /** v4.2.7：class / title / aria-label / data-* 里的锁或 VIP 图标也要认出来 */
      var probe = (el.innerHTML || '') + ' ' + (el.className || '')
        + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')
        + ' ' + (el.getAttribute('data-title') || '') + ' ' + (el.getAttribute('data-tip') || '');
      if (/lock|锁|suo|vip|VIP|会员|尊享|付费|开通/.test(probe)) return true;
      if (LOGIN_HINTS.test(el.textContent || '')) return true;
      var p: HTMLElement | null = el;
      for (var depth = 0; p && depth < 3; depth++) {
        var cls = (p.className && String(p.className)) || '';
        if (LOGIN_HINTS.test(cls)) return true;
        p = p.parentElement;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /** 是否出现可见的登录/会员遮罩（v4.2.7：未登录自动升档后的失败回退依据） */
  function detectLoginMask(doc: Document): boolean {
    try {
      var v = findMainVideo(doc);
      var all = doc.querySelectorAll('div,section,aside,article');
      for (var i = 0; i < all.length && i < 500; i++) {
        var el = all[i] as HTMLElement;
        if (v && (el === v || el.contains(v))) continue;
        if (insideChrome(el)) continue;
        var st = (el.ownerDocument.defaultView || window).getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.3) continue;
        var cls = String(el.className || '');
        if (st.position !== 'fixed' && st.position !== 'absolute' && st.position !== 'sticky'
          && !/login|mask|dialog|modal|pop|vip/i.test(cls)) continue;
        var txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 200) continue;
        if (!/(扫码登录|请先登录|登录后(播放|观看)?|登录观看|开通会员|试看|VIP专享)/.test(txt)) continue;
        var r = el.getBoundingClientRect();
        if (r.width > 60 && r.height > 20) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /** 元素是否"像可点的控件"（避免把正文里提到 1080P 的段落当档位） */
  function looksLikeControl(el: HTMLElement): boolean {
    try {
      var st = (el.ownerDocument.defaultView || window).getComputedStyle(el);
      if (st.cursor === 'pointer') return true;
    } catch (e) { /* ignore */ }
    try {
      if (el.hasAttribute('onclick') || el.hasAttribute('tabindex')) return true;
      var tag = el.tagName;
      return tag === 'BUTTON' || tag === 'A' || tag === 'LI';
    } catch (e) { return false; }
  }

  /**
   * 读播放器的清晰度列表。
   *
   * ⚠ **只在播放器容器内扫**（`findPlayerRoot` 的结果），且跳过导航区与 `<a href>`。
   * 扫全页会把官网顶栏的「4K 专区」当档位（见 `findPlayerRoot` 上方说明）。
   */
  function readQualities(doc: Document): QualityLike[] {
    var out: QualityLike[] = [];
    var seen: Record<string, boolean> = {};
    var video = findMainVideo(doc);
    if (!video) return out;
    var root = findPlayerRoot(video, doc);
    var all = root.querySelectorAll('a,button,li,span,div,p,em,i,strong,label');
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      if (!isQualityCandidate(el, root)) continue;
      var txt = (el.textContent || '').trim();
      if (!txt || txt.length > 12) continue;
      // 只认"叶子"（内部还有同样文本的子元素时交给子元素，避免重复收）
      if (el.children && el.children.length > 0) {
        var childTxt = (el.children[0] as HTMLElement).textContent || '';
        if (childTxt.trim() === txt) continue;
      }
      var cls = classifyLabel(txt);
      if (!cls) continue;
      /**
       * ⚠ 这里只看**布局尺寸**，不看可见性。
       * 画质控件被软保留（`opacity:0` + `visibility:hidden`）后
       * `clientWidth/clientHeight` 仍是真实值 —— 这正是"看不见但读得到"的关键。
       */
      if (areaOf(el) <= 0) continue;
      if (!looksLikeControl(el)) continue;
      var key = cls.label;
      if (seen[key]) continue;
      seen[key] = true;
      if (el.getAttribute('data-sbx-q') !== cls.label) el.setAttribute('data-sbx-q', cls.label);
      out.push({
        id: key,
        label: cls.label,
        height: cls.height,
        requiresLogin: hasLockOrVip(el),
        selected: isActiveEl(el),
        _el: el
      });
    }
    out.sort(function (a, b) { return b.height - a.height; });
    return out;
  }

  var failedQualities: Record<string, boolean> = {};

  /**
   * 按登录态选档（**纯函数语义，单测直接覆盖**）。
   *  · 已登录：选最高（含 requiresLogin 档），跳过本次文档已拉黑的失败档；
   *  · 未登录：**跳过 requiresLogin**，且有更低免登录档时不盲升 4K（央视常把 4K 锁图标藏在 SVG 里）；
   *  · 全都 requiresLogin（罕见）→ null，调用方保留现状并提示登录。
   */
  function chooseQuality(
    list: Array<{ id: string; height: number; requiresLogin: boolean }>,
    loggedIn: boolean,
    excludeIds?: string[]
  ): { id: string } | null {
    if (!list || !list.length) return null;
    var ex: Record<string, boolean> = {};
    for (var k in failedQualities) { if (failedQualities[k]) ex[k] = true; }
    if (excludeIds && excludeIds.length) {
      for (var j = 0; j < excludeIds.length; j++) ex[excludeIds[j]] = true;
    }
    var hasSub4kFree = false;
    if (!loggedIn) {
      for (var m = 0; m < list.length; m++) {
        var qm = list[m];
        if (!qm.requiresLogin && !ex[qm.id] && qm.height < 2160) { hasSub4kFree = true; break; }
      }
    }
    for (var i = 0; i < list.length; i++) {
      var q = list[i];
      if (ex[q.id]) continue;
      if (!loggedIn && q.requiresLogin) continue;
      if (!loggedIn && hasSub4kFree && q.height >= 2160) continue;
      return { id: q.id };
    }
    return null;
  }

  /**
   * 画出"画质控件路径"集合（`qPath`）：所有**画质档位 / 画质开关**元素的祖先。
   *
   * ⚠ 只用来决定"软保留还是硬隐藏"，**绝不并入可见白名单**。
   * 这也是旧版最致命的一处：并进 keep 就等于把整页放出来了。
   *
   * ⚠ 同样必须**限定在播放器容器内** —— 否则官网顶栏的「4K 专区」会把
   * `<nav>` / `<header>` 的祖先链全拉进软保留集合，等于把导航又"保"住了。
   */
  function collectQualityPath(doc: Document): { path: Set<Element>; leaves: number } {
    var path = new Set<Element>();
    var leaves = 0;
    var video = findMainVideo(doc);
    if (!video) return { path: path, leaves: leaves };
    var root = findPlayerRoot(video, doc);
    var all = root.querySelectorAll('a,button,li,span,div,p,em,i,strong,label');
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      if (!isQualityCandidate(el, root)) continue;
      var txt = (el.textContent || '').trim();
      if (!txt || txt.length > 12) continue;
      if (!classifyLabel(txt) && !QUALITY_TOGGLE.test(txt)) continue;
      leaves++;
      var p: HTMLElement | null = el;
      for (var d = 0; p && p !== doc.documentElement && d < 14; d++) {
        path.add(p);
        /** **到播放器容器就停**：不再向上污染公共容器 */
        if (p === root || p === doc.body) break;
        p = p.parentElement;
      }
    }
    return { path: path, leaves: leaves };
  }

  /**
   * 点开"画质/清晰度"开关（档位菜单通常展开后才渲染）。
   * 返回 true 表示找到了开关并点了；调用方应等一小会儿再 `qualities()`。
   */
  function openQualityMenu(doc: Document): boolean {
    var video = findMainVideo(doc);
    if (!video) return false;
    var root = findPlayerRoot(video, doc);
    var all = root.querySelectorAll('a,button,li,span,div,em,i,strong,label');
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      if (!isQualityCandidate(el, root)) continue;
      var txt = (el.textContent || '').trim();
      if (!txt || txt.length > 8) continue;
      if (!QUALITY_TOGGLE.test(txt)) continue;
      if (classifyLabel(txt)) continue;   // 这本身就是档位，不是开关
      try { el.click(); return true; } catch (e) { /* 下一个 */ }
    }
    return false;
  }

  /* ============================================================
     ⑤ 状态（真实分辨率 / 静音 / 音量）
     ============================================================ */

  function statusOf(doc: Document, preloaded?: QualityLike[]): {
    videoWidth: number; videoHeight: number;
    muted: boolean; volume: number;
    qualityId: string; hasVideo: boolean;
  } {
    var v = findMainVideo(doc);
    var qs = preloaded || readQualities(doc);
    var sel = '';
    for (var i = 0; i < qs.length; i++) { if (qs[i].selected) { sel = qs[i].id; break; } }
    if (!sel && qs.length) sel = qs[0].id;
    return {
      videoWidth: v ? (v.videoWidth || 0) : 0,
      videoHeight: v ? (v.videoHeight || 0) : 0,
      muted: v ? !!v.muted : false,
      volume: v ? Math.round((v.volume || 0) * 100) : 0,
      qualityId: sel,
      hasVideo: !!v
    };
  }

  /** 播放主 <video>（供主进程踢活/恢复统一调用） */
  function playActive(doc: Document): boolean {
    var v = findMainVideo(doc);
    if (!v) return false;
    try {
      var p = v.play();
      if (p && typeof p.catch === 'function') p.catch(function () { /* ignore */ });
      return true;
    } catch (e) { return false; }
  }

  /** 切换主 <video> 暂停/播放，同步 userPaused 标记 */
  function togglePause(doc: Document): boolean | null {
    var v = findMainVideo(doc);
    if (!v) return null;
    try {
      if (v.paused) {
        userPaused = false;
        var p = v.play();
        if (p && typeof p.catch === 'function') p.catch(function () { /* ignore */ });
        return false;
      }
      userPaused = true;
      v.pause();
      return true;
    } catch (e) { return null; }
  }

  /** 主 <video> 是否暂停 */
  function isPaused(doc: Document): boolean | null {
    var v = findMainVideo(doc);
    return v ? !!v.paused : null;
  }

  /** v4.6.6：按目标态显式设暂停/播放（一起看同步用，绝不盲目反相） */
  function setPaused(doc: Document, paused: boolean): boolean | null {
    var v = findMainVideo(doc);
    if (!v) return null;
    try {
      if (paused) {
        userPaused = true;
        v.pause();
        return true;
      }
      userPaused = false;
      var p = v.play();
      if (p && typeof p.catch === 'function') p.catch(function () { /* ignore */ });
      return false;
    } catch (e) { return null; }
  }

  /** 切换主 <video> 静音状态 */
  function toggleMute(doc: Document): boolean | null {
    var v = findMainVideo(doc);
    if (!v) return null;
    try {
      v.muted = !v.muted;
      return !!v.muted;
    } catch (e) { return null; }
  }

  /** 任意 <video> 已解出画面或就绪帧 */
  function hasDecodedFrame(doc: Document): boolean {
    try {
      var vs = doc.querySelectorAll('video');
      for (var i = 0; i < vs.length; i++) {
        var e = vs[i] as HTMLVideoElement;
        if ((e.videoWidth || 0) > 0 || e.readyState >= 2) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /** 音量：入参 0~100（全工程统一单位），在最底层转 0~1 */
  function setVolume(doc: Document, v100: number): number {
    var v = findMainVideo(doc);
    if (!v) return 0;
    var n = Math.max(0, Math.min(100, Math.round(Number(v100) || 0)));
    try {
      v.volume = Math.max(0, Math.min(1, n / 100));
      v.muted = false;
    } catch (e) { /* ignore */ }
    return n;
  }

  /** 解静音（官网 JS 会自动改回 true，主进程前 8 秒持续盯防） */
  function unmute(doc: Document): boolean {
    var v = findMainVideo(doc);
    if (!v) return false;
    try {
      if (v.muted) v.muted = false;
      if ((v.volume || 0) <= 0.001) v.volume = 1;
      return !v.muted;
    } catch (e) { return false; }
  }

  /* ============================================================
     ⑥ 主隔离流程（幂等，可重复调用）
     ============================================================ */

  /**
   * **央视服务端版权/时段限播检测**（只读，不做任何伪造请求）。
   *
   * 真机实测（干净 Chrome UA 直连 vdn 接口）：
   *   vdn 接口回 `{"status":"20","tip_msg":"抱歉，该视频暂时无法播放","play":"0"}`
   * 页面里对应显示 `#error_msg_player`：
   *   「由于播出安排变更，暂不支持播放该时段内容」
   *
   * 这里只**如实报告**这个事实（给界面决定要不要自动换台），
   * 绝不尝试绕过（伪造 UA/Referer/签名骗过排期校验是另一类改动）。
   */
  var RESTRICTION_PATTERNS = /暂不支持播放该时段内容|暂时无法播放|由于播出安排变更/;

  /**
   * ⚠ 用**页面已存活时长**而不是"连续观察时长"做门槛。
   *
   * 之前用 `stalledSince`（第一次看到无数据时记时间）有个坑：
   * `isolate()` 每次重建 document 上下文时该变量可能被重置，
   * 而且验收脚本等不了十几秒。改成 `performance.now()` —— 这是
   * 文档创建以来的毫秒数，天然单调，不依赖我们自己的状态。
   */
  var STALL_MIN_DOC_MS = 9000;
  /**
   * **一旦判定过"静默卡死"就不再回退**。
   *
   * 真机问题（v3.2.0）：`isolate()` 会重算 `lastStats`，而它跑的时刻
   * 可能还没到 9 秒门槛（或被 healWatch 的更新覆盖），于是
   * `restricted` 在 true/false 之间抖动 —— 主进程轮询恰好落在 false
   * 的那一帧就永远看不到状态卡（实测 42 秒内每次都读到 false，
   * 而直接读 `__SBX__.stats()` 是 true）。
   * 卡死是一个单向事实：页面恢复播放了才该清。
   */
  var stallLatched = false;

  function detectSilentStall(doc: Document): { stalled: boolean; text: string } {
    try {
      var v = findMainVideo(doc);
      if (!v) return { stalled: false, text: '' };
      var playing = v.readyState >= 2;
      var hasBuf = false;
      try { hasBuf = !!(v.buffered && v.buffered.length > 0); } catch (e) { /* */ }
      /** 真出画了 → 清锁（页面自己恢复了） */
      if (playing || hasBuf) { stallLatched = false; return { stalled: false, text: '' }; }
      if (stallLatched) {
        return {
          stalled: true,
          text: '播放器已连上但分片数据一直拿不到（这个频道是央视加密流，通常需要登录央视账号）',
        };
      }
      /** MSE 已挂（blob: 源）才说明"播放器起来了但没数据"，不是"还没开始" */
      var isMse = String(v.currentSrc || v.src || '').indexOf('blob:') === 0;
      if (!isMse) return { stalled: false, text: '' };
      var alive = 0;
      try { alive = window.performance && performance.now ? performance.now() : 0; } catch (e) { alive = 0; }
      if (alive < STALL_MIN_DOC_MS) return { stalled: false, text: '' };
      /** 页面有可见错误文案时让 detectRestriction 走自己的文案，这里不抢 */
      var rg = detectRestriction(doc);
      if (rg.restricted) return { stalled: false, text: '' };
      stallLatched = true;
      return {
        stalled: true,
        text: '播放器已连上但分片数据一直拿不到（这个频道是央视加密流，通常需要登录央视账号）',
      };
    } catch (e) {
      return { stalled: false, text: '' };
    }
  }

  function detectRestriction(doc: Document): { restricted: boolean; text: string } {
    try {
      var box = doc.querySelector('#error_msg_player');
      if (box) {
        var txt = (box.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && RESTRICTION_PATTERNS.test(txt)) {
          return { restricted: true, text: txt.slice(0, 120) };
        }
      }
      /** 兜底：有些页面把提示放在别处（`.error-msg` / `.player-tip`） */
      var alt = doc.querySelector('.error-msg, .player-tip, .error_tip');
      if (alt) {
        var t2 = (alt.textContent || '').replace(/\s+/g, ' ').trim();
        if (t2 && RESTRICTION_PATTERNS.test(t2)) {
          return { restricted: true, text: t2.slice(0, 120) };
        }
      }
      /**
       * **最后兜底：扫整页可见文本**（v3.2.0 真机实锤）。
       *
       * 现场证据：应用日志明确抓到限播文案
       * 「由于播出安排变更，暂不支持播放该时段内容」，
       * 但 `restricted` 一直是 false —— 说明这段文字**不在**上面三个选择器里
       * （央视改版后把它渲染在别的容器，且 class 名不稳定）。
       * 直接扫 `body.innerText`：文案本身就是唯一的、强特征的中文句子，
       * 误判风险极低（正常播放时页面不会出现这句话）。
       */
      var body = doc.body;
      if (body) {
        var all = (body.innerText || '').replace(/\s+/g, ' ');
        var m = all.match(RESTRICTION_PATTERNS);
        if (m) {
          /** 取命中位置前后一段作为可读文本（避免整页塞进提示里） */
          var idx = all.indexOf(m[0]);
          var seg = all.slice(Math.max(0, idx - 10), Math.min(all.length, idx + 60)).trim();
          return { restricted: true, text: seg.slice(0, 120) };
        }
      }
      return { restricted: false, text: '' };
    } catch (e) {
      return { restricted: false, text: '' };
    }
  }

  var lastStats = {
    hiddenSiblings: 0, hiddenOverlays: 0, softKept: 0, pinned: false, hasVideo: false,
    restricted: false, restrictionText: '',
  };

  var isolateCalls = 0;
  var isolateDepth = 0;
  function isolate(): typeof lastStats {
    isolateCalls++;
    /** 隔离手术自身的样式/属性写入不能反过来触发 MutationObserver 风暴 */
    if (isolateDepth === 0 && mo) { try { mo.disconnect(); } catch (e) { /* ignore */ } }
    isolateDepth++;
    try {
      return isolateCore();
    } finally {
      isolateDepth--;
      if (isolateDepth === 0 && mo) { try { observeMo(); } catch (e) { /* ignore */ } }
    }
  }

  function isolateCore(): typeof lastStats {
    var doc = document;

    // 护罩先在（跳转/重建 DOM 时它的 style 可能被冲掉）
    if (shieldOn) ensureShield(doc);

    var video = findMainVideo(doc);
    /**
     * **iframe 兜底**：主框架没有 video 时，把最大的 iframe 钉满视口。
     * 子帧里的 video 由主进程往子帧注入本脚本后自己钉。
     */
    if (!video) {
      var frameEl = findMainFrameEl(doc);
      if (!frameEl) {
        var rg = detectRestriction(doc);
        lastStats = {
          hiddenSiblings: 0, hiddenOverlays: 0, softKept: 0, pinned: false, hasVideo: false,
          restricted: rg.restricted, restrictionText: rg.text,
        };
        return lastStats;
      }
      var fChain = collectChain(frameEl, doc);
      var fKeep = new Set<Element>(fChain);
      var fQ = collectQualityPath(doc);
      markChain(fChain);
      for (var fi = 0; fi < fChain.length; fi++) {
        for (var fp = 0; fp < ANCESTOR_RESET.length; fp++) {
          setImportant(fChain[fi], ANCESTOR_RESET[fp][0], ANCESTOR_RESET[fp][1]);
        }
      }
      pinVideo(frameEl);
      /** 先钉后撤（顺序错了就是黑屏） */
      liftShield(doc);
      var fh = hideNonKeepSiblings(fChain, fKeep, fQ.path, doc);
      var fo = hideFloatingOverlays(fKeep, fQ.path, doc);
      var frg = detectRestriction(doc);
      lastStats = {
        hiddenSiblings: fh.hidden, hiddenOverlays: fo, softKept: fh.soft + fQ.path.size,
        pinned: true, hasVideo: false,
        restricted: frg.restricted, restrictionText: frg.text,
      };
      return lastStats;
    }

    /** 主链：video → body；画质路径只用于"软保留"，不并入白名单 */
    var chain = collectChain(video, doc);
    var keep = new Set<Element>(chain);
    var qp = collectQualityPath(doc);

    markChain(chain);

    /**
     * **顺序铁律：先钉 video + 清祖先约束，再撤护罩，最后隐藏杂物。**
     * 反过来（先撤护罩）会让网页内容在"钉死"之前闪出来，
     * 而如果护罩留在钉死之后，`video{visibility:hidden}` 又可能压住画面。
     */
    freeAncestors(chain, doc);
    pinVideo(video);
    liftShield(doc);
    /**
     * **再加一道保险**：如果此刻视频已经有帧（`readyState>=2` / `videoWidth>0`），
     * 把 video 与整条祖先链强制设为可见 —— 不依赖任何扫描结果。
     */
    forceRevealIfPlaying(doc);

    var hs = hideNonKeepSiblings(chain, keep, qp.path, doc);
    var ho = hideFloatingOverlays(keep, qp.path, doc);

    /**
     * **自动起播踢活 + 首帧自愈必须在找到 video 之后立刻挂上**。
     *
     * 这是"进直播页自动播第一台卡首帧"的修复点：无用户手势时播放器被
     * 停在首帧，底栏能读到 1280×720 但画面不动。`isolate()` 会被
     * `dom-ready` / `did-finish-load` / MutationObserver 反复调用，
     * 两个函数内部都做了幂等（`healTimer` 只建一次；`kickPlay` 只在
     * paused 时动作），重复调用无害。
     */
    kickPlay(video, 'isolate');
    startHealWatch(doc);

    var rg2 = detectRestriction(doc);
    /**
     * **DRM/静默卡死也要如实上报**（v3.2.0）。
     *
     * CCTV-1 等频道是加密流，未登录时页面**一个字都不显示**，
     * `buffered` 为空、分片请求全 0 —— 用户只看到黑屏。
     * 这里把这种情况并入 `restricted`，让界面走同一套状态卡。
     */
    var drm2 = detectSilentStall(doc);
    var isRestricted = rg2.restricted || drm2.stalled;
    var restrictionTxt = rg2.text || drm2.text;
    /**
     * ⚠ **粘滞**：已经上报过的"不可播"不要被后续更早的采样覆盖成 false。
     * 只有在"真的出画"时才由 `detectSilentStall` 内部清 `stallLatched`。
     */
    if (!isRestricted && stallLatched) {
      isRestricted = true;
      restrictionTxt = '播放器已连上但分片数据一直拿不到（这个频道是央视加密流，通常需要登录央视账号）';
    }
    lastStats = {
      hiddenSiblings: hs.hidden,
      hiddenOverlays: ho,
      softKept: hs.soft,
      pinned: true,
      hasVideo: true,
      restricted: isRestricted,
      restrictionText: restrictionTxt,
    };
    return lastStats;
  }

  /* ============================================================
     ⑦ MutationObserver + 10 秒复检（播放器初始化重绘会改回去）
     ============================================================ */

  var mo: MutationObserver | null = null;
  var mutLast = '';
  function observeMo(): void {
    if (!mo) return;
    var root = document.documentElement || document.body;
    if (!root) return;
    mo.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class']
    });
  }

  var pending = false;
  var lastScheduledAt = 0;
  function scheduleIsolate(): void {
    if (pending) return;
    pending = true;
    /** 200ms 节流：DOM 抖动/播放器重绘不允许把 isolate() 打成连续风暴 */
    var now = Date.now();
    var wait = Math.max(0, 200 - (now - lastScheduledAt));
    lastScheduledAt = now + wait;
    var run = (): void => {
      pending = false;
      try { isolate(); } catch (e) { /* ignore */ }
    };
    try {
      setTimeout(run, wait);
    } catch (e) { /* ignore */ }
  }

  /* ============================================================
     ⑦.5 双击画面 → 切换全屏（第四层输入收口）
     ------------------------------------------------------------
     央视页把 `<video>` 钉满视口后，双击落在**页面自己**的文档里：
     主进程的 `before-input-event` 只收键盘，收不到鼠标双击；
     而 `<video>` 是页面元素，也不是我们的 DOM。
     这里在捕获阶段听 `dblclick`，往 console 打一个**哨兵字符串**，
     由 EmbedEngine 的 `console-message` 监听转发给 StageCoordinator ——
     与 mpv 双击 / HUD 双击 / 渲染层 onDoubleClick 共用同一个
     `actToggleFullscreen()`，全屏状态只有一个真源。
     ============================================================ */

  var DBL_SENTINEL = '__SBX_DBLCLICK__';

  function bindDblClick(): void {
    try {
      if (W.__sbxDblBound) return;
      W.__sbxDblBound = true;
      document.addEventListener('dblclick', function (e) {
        var t = e.target as HTMLElement | null;
        /** 播放器自己的按钮（画质/音量/全屏）和输入框上双击不抢 */
        try {
          if (t && t.closest && t.closest('button,a,input,select,textarea,[role="button"]')) return;
        } catch (err) { /* ignore */ }
        try { console.log(DBL_SENTINEL); } catch (err) { /* ignore */ }
      }, true);
    } catch (e) { /* ignore */ }
  }

  function startObserver(): void {
    try {
      mo = new MutationObserver(function (records) {
        var v = findMainVideo(document);
        for (var i = 0; i < records.length; i++) {
          var r = records[i];
          var tt = r.target as any;
          /**
           * v4.2.7：只对「与主 video 相关的改动」调度隔离。
           * 页面里加载动画/图标（如 span.btn_icon）每帧改 style 与画面无关，
           * 旧版会让整个页面永远 5 次/秒跑 isolate()。
           */
          var near = !v || tt === document.body || tt === document.documentElement
            || tt === v || (tt.contains && tt.contains(v))
            || (tt.hasAttribute && tt.hasAttribute(KEEP_ATTR));
          if (r.type === 'childList' && (r.addedNodes.length > 0)) {
            var hit = !v;
            for (var n = 0; !hit && n < r.addedNodes.length; n++) {
              var an = r.addedNodes[n] as any;
              if (!an || !an.tagName) continue;
              if (an.tagName === 'VIDEO') { hit = true; break; }
              try { if (an.querySelector && an.querySelector('video')) { hit = true; break; } } catch (e) { /* */ }
            }
            if (!hit && !near) continue;
            mutLast = 'childList@' + (tt.tagName || '') + '#' + (tt.id || '') + '.' + String(tt.className || '').slice(0, 40);
            scheduleIsolate(); return;
          }
          if (r.type === 'attributes') {
            if (!near) continue;
            mutLast = 'attr:' + (r.attributeName || '') + '@' + (tt.tagName || '') + '#' + (tt.id || '') + '.' + String(tt.className || '').slice(0, 40);
            scheduleIsolate(); return;
          }
        }
      });
      observeMo();
    } catch (e) { /* ignore */ }
  }

  /* ============================================================
     ⑧ 对外 API
     ============================================================ */

  function setQuality(id: string): { ok: boolean; qualityId: string; label: string; error?: string } {
    var qs = readQualities(document);
    var target: QualityLike | null = null;
    for (var i = 0; i < qs.length; i++) { if (qs[i].id === id) { target = qs[i]; break; } }
    if (!target || !target._el) {
      return { ok: false, qualityId: id, label: '', error: '没找到这一档清晰度（页面可能还没加载完）' };
    }
    try {
      target._el.click();
    } catch (e) {
      try {
        target._el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      } catch (e2) {
        return { ok: false, qualityId: id, label: target.label, error: '点不动这一档清晰度' };
      }
    }
    return { ok: true, qualityId: target.id, label: target.label };
  }

  /** 按登录态自动升到最高清（已登录含 VIP 档；未登录跳过需登录档与盲升 4K） */
  function autoUpgrade(loggedIn: boolean, excludeIds?: string[]): { ok: boolean; qualityId: string; label: string; error?: string } {
    var qs = readQualities(document);
    if (!qs.length) return { ok: false, qualityId: '', label: '', error: '还没读到清晰度列表' };
    var pick = chooseQuality(qs, loggedIn, excludeIds);
    if (!pick) return { ok: false, qualityId: '', label: '', error: '所有清晰度都需要登录' };
    var cur = '';
    var curEl: HTMLElement | null = null;
    for (var i = 0; i < qs.length; i++) { if (qs[i].selected) { cur = qs[i].id; curEl = qs[i]._el || null; break; } }
    if (cur === pick.id) {
      var lab = '';
      for (var j = 0; j < qs.length; j++) { if (qs[j].id === pick.id) { lab = qs[j].label; break; } }
      return { ok: true, qualityId: pick.id, label: lab };
    }
    var res = setQuality(pick.id);
    /** 未登录态点了某档后弹登录罩/会员遮罩 → 记入黑名单并立刻点回原档 */
    if (res.ok && !loggedIn && detectLoginMask(document)) {
      failedQualities[pick.id] = true;
      var pickLabel = '';
      for (var k = 0; k < qs.length; k++) { if (qs[k].id === pick.id) { pickLabel = qs[k].label; break; } }
      if (curEl) { try { curEl.click(); } catch (e) { /* ignore */ } }
      return { ok: false, qualityId: pick.id, label: pickLabel, error: '该清晰度需要登录，已回退原档' };
    }
    return res;
  }

  /** 将黑屏/登录墙失败档记入本代黑名单，并回退到安全的 ≤720P 档 */
  function markQualityFailed(id: string): void {
    if (id) failedQualities[id] = true;
  }

  function fallbackQuality(maxHeight?: number): { ok: boolean; qualityId: string; label: string; error?: string } {
    var limit = typeof maxHeight === 'number' && maxHeight > 0 ? maxHeight : 720;
    var qs = readQualities(document);
    if (!qs.length) return { ok: false, qualityId: '', label: '', error: '还没读到清晰度列表' };
    var cur = '';
    for (var i = 0; i < qs.length; i++) { if (qs[i].selected) { cur = qs[i].id; break; } }
    if (cur) failedQualities[cur] = true;
    var safe: QualityLike | null = null;
    for (var j = 0; j < qs.length; j++) {
      var q = qs[j];
      if (q.requiresLogin || failedQualities[q.id]) continue;
      if (q.height <= limit) { safe = q; break; }
    }
    if (!safe) {
      for (var k = qs.length - 1; k >= 0; k--) {
        if (!qs[k].requiresLogin && !failedQualities[qs[k].id]) { safe = qs[k]; break; }
      }
    }
    if (!safe) return { ok: false, qualityId: '', label: '', error: '没有可回退的免登录清晰度' };
    return setQuality(safe.id);
  }

  /**
   * **合并快照（v4.2.7）**：一次 executeJavaScript 拿全
   * 清晰度 + 分辨率/音量 + 播放推进 + 登录罩 + 隔离统计。
   * 结束 buildMeta 的 3 次串行跨进程往返。
   */
  function snapshot() {
    var v = findMainVideo(document);
    /** 只扫一次画质列表并复用给 statusOf，消除单次 snapshot 内双倍 DOM 扫描 */
    var rawQs = readQualities(document);
    var st = statusOf(document, rawQs);
    var qs = rawQs.map(function (q) {
      return { id: q.id, label: q.label, height: q.height, requiresLogin: q.requiresLogin, selected: q.selected };
    });
    var s = lastStats;
    return {
      videoWidth: st.videoWidth, videoHeight: st.videoHeight,
      muted: st.muted, volume: st.volume, qualityId: st.qualityId, hasVideo: st.hasVideo,
      qualities: qs,
      playing: !!v && v.readyState >= 2 && !v.paused && v.videoWidth > 0,
      paused: v ? !!v.paused : true,
      currentTime: v ? Number((v.currentTime || 0).toFixed(2)) : 0,
      readyState: v ? v.readyState : 0,
      videoCount: document.querySelectorAll('video').length,
      loginMask: detectLoginMask(document),
      hiddenSiblings: s.hiddenSiblings, hiddenOverlays: s.hiddenOverlays,
      softKept: s.softKept, pinned: s.pinned,
      restricted: s.restricted, restrictionText: s.restrictionText,
      calls: isolateCalls,
    };
  }

  /** 采样主 <video> 当前帧的纯黑占比（160px 宽等比缩放，修复旧版 90*aspect 高度算错） */
  function probeFrame(): { ok: boolean; nonBlackRatio: number } {
    try {
      var v = findMainVideo(document);
      if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return { ok: false, nonBlackRatio: 0 };
      var w = 160;
      var h = Math.max(1, Math.round(w * (v.videoHeight / v.videoWidth)));
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      var ctx = c.getContext('2d');
      if (!ctx) return { ok: false, nonBlackRatio: 0 };
      ctx.drawImage(v, 0, 0, w, h);
      var d = ctx.getImageData(0, 0, w, h).data;
      var n = w * h;
      var nonBlack = 0;
      for (var i = 0; i < n; i++) {
        var o = i * 4;
        if (d[o] > 18 || d[o + 1] > 18 || d[o + 2] > 18) nonBlack++;
      }
      return { ok: true, nonBlackRatio: nonBlack / n };
    } catch (e) { return { ok: false, nonBlackRatio: 0 }; }
  }

  W.__SBX__ = {
    version: 1,
    isolate: isolate,
    stats: function () { return lastStats; },
    qualities: function () {
      return readQualities(document).map(function (q) {
        return { id: q.id, label: q.label, height: q.height, requiresLogin: q.requiresLogin, selected: q.selected };
      });
    },
    chooseQuality: chooseQuality,
    autoUpgrade: autoUpgrade,
    markQualityFailed: markQualityFailed,
    fallbackQuality: fallbackQuality,
    setQuality: setQuality,
    openQualityMenu: function () { return openQualityMenu(document); },
    status: function () { return statusOf(document); },
    setVolume: function (v: number) { return setVolume(document, v); },
    unmute: function () { return unmute(document); },
    playActive: function () { return playActive(document); },
    togglePause: function () { return togglePause(document); },
    setPaused: function (paused: boolean) { return setPaused(document, !!paused); },
    isPaused: function () { return isPaused(document); },
    toggleMute: function () { return toggleMute(document); },
    hasDecodedFrame: function () { return hasDecodedFrame(document); },
    /** 诊断：护罩是否仍开启（没有 video 时必须一直开着） */
    shielded: function () { return shieldOn; },
    calls: function () { return isolateCalls; },
    snapshot: snapshot,
    probeFrame: probeFrame,
    mut: function () { return mutLast; },
    setUserPaused: function (b: boolean) { userPaused = !!b; return userPaused; },
    loginMask: function () { return detectLoginMask(document); }
  };

  /* ============================================================
     ⑨ 启动：立刻装护罩 + 隔离一次 + 起观察者
     ============================================================ */
  /**
   * **护罩必须最先装，不能等 isolate 里那次**。
   * `isolate()` 内部虽然也会 ensureShield，但它前面要跑 findMainVideo 等逻辑；
   * 万一那些逻辑在某个畸形页面上抛异常，护罩就装不上了 —— 黑底保护是硬承诺。
   */
  try { ensureShield(document); } catch (e) { /* ignore */ }
  try { isolate(); } catch (e) { /* ignore */ }
  bindDblClick();
  startObserver();

  /**
   * **前 10 秒每 500ms 复检一次**。
   *
   * 真实央视播放器的初始化是"渐进重绘"：它会在 2~8 秒里多次重建 DOM、
   * 重写祖先内联样式（把 `transform` / `overflow` 改回去），
   * 只靠 MutationObserver 会漏掉"改完又改回来"的时序。
   */
  var ticks = 0;
  var timer = setInterval(function () {
    ticks++;
    try { isolate(); } catch (e) { /* ignore */ }
    if (ticks >= 20) { clearInterval(timer); }
  }, 500);
})();
