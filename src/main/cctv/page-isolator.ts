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
 * 三层隔离（对付「手机访问」二维码、导航、侧栏、弹幕、推荐浮层）：
 *   ① **网络层**：主进程在 `session.webRequest.onBeforeRequest` 里拦掉
 *      悬浮工具条/扫码浮窗/统计脚本（放行鉴权、CDM、播放核心）—— 见 `cctv/network-filter.ts`；
 *   ② **DOM 白名单手术**：
 *      · 找面积最大的 `<video>`；
 *      · 沿 `parentElement` 回溯到 `body`，每层打 `data-sbx-keep="1"`；
 *      · **每一层祖先的所有非标记兄弟节点**全部强制隐藏（不只是 body 的直系子节点）；
 *      · 所有**不在祖先链上**的 `position: fixed / sticky` 浮层（二维码盒就属于这类）全部隐藏；
 *      · `<video>` 钉死 `position:fixed; inset:0; 100vw/100vh; object-fit:contain`；
 *      · 祖先链全部 `overflow: visible`（否则放大后会被裁）。
 *   ③ **MutationObserver 持续盯防**：官网 2~5 秒后动态插入的浮层，下一帧就被消灭。
 *
 * 画质（这是「登录解锁 1080P」的落地）：
 *   · `qualities()` 读出播放器的档位列表，逐档标出 `requiresLogin`（锁图标 / VIP / 需登录文案）；
 *   · `autoUpgrade()` 按登录态选档：已登录 → 最高清；未登录 → **跳过需登录档**取免登录最高清；
 *   · `setQuality(id)` 真点那一档（走 element.click()，和用户手点同一条路径）。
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

  /** 强制隐藏用的 CSS（`!important` 一个都不能少，官网很多规则也带 important） */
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
    ['background', '#000'],
    ['z-index', '2147483647'],
    ['margin', '0'],
    ['padding', '0'],
    ['border', '0'],
    ['transform', 'none'],
    ['visibility', 'visible'],
    ['opacity', '1'],
    ['pointer-events', 'auto']
  ];

  /**
   * 画质标签词表（**按清晰度从高到低**）。
   *
   * `height` 用于「最高清」的判定；词表顺序用于同高度时的稳定排序。
   * 央视不同时期的播放器用的词不完全一样，所以宁可多列。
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

  /* ============================================================
     小工具
     ============================================================ */

  function forceHide(el: HTMLElement | null): void {
    if (!el || !el.style) return;
    try {
      el.style.setProperty('display', HIDE_CSS.display, 'important');
      el.style.setProperty('visibility', HIDE_CSS.visibility, 'important');
      el.style.setProperty('pointer-events', HIDE_CSS.pointerEvents, 'important');
      el.style.setProperty('opacity', HIDE_CSS.opacity, 'important');
    } catch (e) { /* ignore */ }
  }

  function setImportant(el: HTMLElement, prop: string, value: string): void {
    try { el.style.setProperty(prop, value, 'important'); } catch (e) { /* ignore */ }
  }

  /** 元素可见面积（不可见返回 0） */
  function areaOf(el: Element): number {
    var w = (el as HTMLElement).clientWidth || 0;
    var h = (el as HTMLElement).clientHeight || 0;
    return w > 0 && h > 0 ? w * h : 0;
  }

  /** 元素是否在「祖先链」里（用 Set 快速判定） */
  function inChain(chain: Set<Element>, el: Element | null): boolean {
    return !!el && chain.has(el);
  }

  /* ============================================================
     ① 找主 `<video>`
     ============================================================ */

  /**
   * 找**面积最大**的 `<video>`。
   *
   * 央视页面上可能同时存在：主播放器、左上角小窗预览、广告位 video
   * （有的只有 1x1 像素但确实在播）。按 clientWidth×clientHeight 取最大，
   * 拿不到布局尺寸时退回 `videoWidth/videoHeight` 属性。
   */
  function findMainVideo(doc: Document): HTMLVideoElement | null {
    var list = doc.querySelectorAll('video');
    var best: HTMLVideoElement | null = null;
    var bestArea = -1;
    for (var i = 0; i < list.length; i++) {
      var v = list[i] as HTMLVideoElement;
      var a = areaOf(v);
      if (a <= 0) a = (v.videoWidth || 0) * (v.videoHeight || 0);
      // 完全没尺寸也不完全排除（有些播放器首次布局前 clientWidth=0），给个最小权重
      if (a <= 0) a = 1;
      if (a > bestArea) { bestArea = a; best = v; }
    }
    return best;
  }

  /* ============================================================
     ② 白名单标记 + 逐层兄弟屏蔽
     ============================================================ */

  /** 从 video 回溯到 body，收集祖先链（不含 body 之外的 html） */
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

  /** 给祖先链打标记（含 video 自己） */
  function markChain(chain: HTMLElement[]): void {
    for (var i = 0; i < chain.length; i++) {
      try { chain[i].setAttribute(KEEP_ATTR, '1'); } catch (e) { /* ignore */ }
    }
  }

  /**
   * **每一层祖先的所有非标记兄弟节点**全部隐藏。
   *
   * 这一步是"彻底清掉右侧手机访问二维码"的关键：
   * 二维码盒往往和播放器容器是**兄弟**（同一个页面 wrapper 下），
   * 只清 body 的直系子节点根本碰不到它。
   */
  function hideNonKeepSiblings(chain: HTMLElement[], doc: Document): number {
    var keep = new Set<Element>(chain);
    var hidden = 0;
    for (var i = 0; i < chain.length; i++) {
      var node = chain[i];
      var parent = node.parentElement;
      if (!parent) continue;
      var kids = parent.children;
      for (var k = 0; k < kids.length; k++) {
        var sib = kids[k];
        if (keep.has(sib)) continue;          // 在祖先链上：留
        if (sib.hasAttribute(KEEP_ATTR)) continue; // 已标记：留
        forceHide(sib as HTMLElement);
        hidden++;
      }
    }
    void doc;
    return hidden;
  }

  /**
   * 所有**不在祖先链上**的 `position: fixed / sticky` 浮层全部隐藏。
   *
   * 二维码浮窗、悬浮工具栏、弹幕层、推荐浮层基本都是 fixed/sticky。
   * 只要它不在 video 的祖先链上，就不可能是画面的一部分，一律干掉。
   */
  function hideFloatingOverlays(chain: HTMLElement[], doc: Document): number {
    var keep = new Set<Element>(chain);
    var all = doc.querySelectorAll('*');
    var hidden = 0;
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      if (keep.has(el)) continue;
      var pos = '';
      try { pos = (el.ownerDocument.defaultView || window).getComputedStyle(el).position; } catch (e) { pos = ''; }
      // 内联样式也看一遍（computedStyle 在某些情况下还没算出来）
      if (!pos) pos = el.style && el.style.position ? el.style.position : '';
      if (pos === 'fixed' || pos === 'sticky') {
        forceHide(el);
        hidden++;
      }
    }
    return hidden;
  }

  /* ============================================================
     ③ 钉死 video + 祖先 overflow
     ============================================================ */

  function pinVideo(video: HTMLElement): void {
    for (var i = 0; i < VIDEO_CSS.length; i++) {
      setImportant(video, VIDEO_CSS[i][0], VIDEO_CSS[i][1]);
    }
  }

  function freeAncestorOverflow(chain: HTMLElement[]): void {
    for (var i = 0; i < chain.length; i++) {
      var el = chain[i];
      setImportant(el, 'overflow', 'visible');
      setImportant(el, 'overflow-x', 'visible');
      setImportant(el, 'overflow-y', 'visible');
      setImportant(el, 'max-width', 'none');
      setImportant(el, 'max-height', 'none');
      // 祖先不能有 transform/filter：会让子元素的 fixed 相对于它定位（画面会缩成一块）
      setImportant(el, 'transform', 'none');
      setImportant(el, 'filter', 'none');
    }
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
      var html = el.innerHTML || '';
      // 锁图标（svg/i 带 lock / 锁）或"登录/VIP"文案
      if (/lock|锁|vip|VIP/.test(html)) return true;
      if (LOGIN_HINTS.test(el.textContent || '')) return true;
      // 祖先里带 login/vip 类名也算（有些播放器把标记放父节点）
      var p: HTMLElement | null = el;
      for (var depth = 0; p && depth < 3; depth++) {
        var cls = (p.className && String(p.className)) || '';
        if (LOGIN_HINTS.test(cls)) return true;
        p = p.parentElement;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /**
   * 读播放器的清晰度列表。
   *
   * 央视 H5 播放器的档位 UI 结构随版本变化，所以**不依赖固定选择器**：
   * 全页扫文本，凡是「短文本 + 命中画质词表」且可点击（有 onclick/tabindex/cursor:pointer
   * 或者父节点像按钮）的元素，就当成一档。同一 label 只保留第一个可见的。
   */
  function readQualities(doc: Document): QualityLike[] {
    var out: QualityLike[] = [];
    var seen: Record<string, boolean> = {};
    var all = doc.querySelectorAll('a,button,li,span,div,p,em,i,strong,label');
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      var txt = (el.textContent || '').trim();
      if (!txt || txt.length > 12) continue;
      // 只认"叶子"（内部还有同样文本的子元素时交给子元素，避免重复收）
      if (el.children && el.children.length > 0) {
        var childTxt = (el.children[0] as HTMLElement).textContent || '';
        if (childTxt.trim() === txt) continue;
      }
      var cls = classifyLabel(txt);
      if (!cls) continue;
      if (areaOf(el) <= 0) continue;            // 不可见的档位不要
      var key = cls.label;
      if (seen[key]) continue;
      // 过滤掉"正文里刚好提到 1080P"的段落：要求元素本身像控件
      var looksControl = false;
      try {
        var st = (el.ownerDocument.defaultView || window).getComputedStyle(el);
        looksControl = st.cursor === 'pointer'
          || el.hasAttribute('onclick')
          || el.hasAttribute('tabindex')
          || el.tagName === 'BUTTON'
          || el.tagName === 'A'
          || el.tagName === 'LI';
      } catch (e) { looksControl = el.tagName === 'BUTTON' || el.tagName === 'LI'; }
      if (!looksControl) continue;

      seen[key] = true;
      out.push({
        id: key,
        label: cls.label,
        height: cls.height,
        requiresLogin: hasLockOrVip(el),
        selected: isActiveEl(el),
        _el: el
      });
    }
    // 高 → 低
    out.sort(function (a, b) { return b.height - a.height; });
    return out;
  }

  /**
   * 按登录态选档（**纯函数语义，单测直接覆盖**）。
   *
   *  · 已登录：选最高（含 requiresLogin 档）；
   *  · 未登录：**跳过 requiresLogin**，选免登录里最高的；
   *  · 如果全都 requiresLogin（罕见），返回 null，调用方保留现状并提示登录。
   */
  function chooseQuality(
    list: Array<{ id: string; height: number; requiresLogin: boolean }>,
    loggedIn: boolean
  ): { id: string } | null {
    if (!list || !list.length) return null;
    for (var i = 0; i < list.length; i++) {
      var q = list[i];
      if (!loggedIn && q.requiresLogin) continue;
      return { id: q.id };
    }
    return null;
  }

  /* ============================================================
     ⑤ 状态（真实分辨率 / 静音 / 音量）
     ============================================================ */

  function statusOf(doc: Document): {
    videoWidth: number; videoHeight: number;
    muted: boolean; volume: number;
    qualityId: string; hasVideo: boolean;
  } {
    var v = findMainVideo(doc);
    var qs = readQualities(doc);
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
      // 有些播放器把音量存 0 来实现"静音"
      if ((v.volume || 0) <= 0.001) v.volume = 1;
      return !v.muted;
    } catch (e) { return false; }
  }

  /**
   * 收集「画质控件」的祖先链，作为**第二类白名单根**。
   *
   * 为什么必须这么做（这是个真会翻车的点）：
   *  1. 画质档位通常渲染在播放器自己的控制条里 —— 那是 `<video>` 的**兄弟**；
   *  2. 如果按"隐藏所有非祖先兄弟"把它们 `display:none` 掉，
   *     档位元素 `clientWidth/clientHeight` 全变 0，`readQualities` 里的
   *     `areaOf(el) <= 0 → continue` 会把它们全部丢掉 → 读不到任何画质、自动升档永远失败；
   *  3. 保留它们不影响"纯净画面"：`<video>` 已经被钉成 `position:fixed; inset:0; z-index:2147483647`，
   *     控制条在它**下面**，用户看不到；而程序化 `.click()` 不受遮挡与 pointer-events 影响。
   *
   * 除了档位文本，也把"画质/清晰度"这类**开关**的祖先链保留 ——
   * 档位菜单往往要点了开关才渲染出来，开关被藏掉就点不到了。
   */
  var QUALITY_TOGGLE = /(画质|清晰度|quality)/i;

  function collectQualityKeepChains(doc: Document): HTMLElement[] {
    var out: HTMLElement[] = [];
    var seen = new Set<Element>();
    var all = doc.querySelectorAll('a,button,li,span,div,p,em,i,strong,label');
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      var txt = (el.textContent || '').trim();
      if (!txt || txt.length > 12) continue;
      if (!classifyLabel(txt) && !QUALITY_TOGGLE.test(txt)) continue;
      var p: HTMLElement | null = el;
      for (var d = 0; p && p !== doc.documentElement && d < 14; d++) {
        if (!seen.has(p)) { seen.add(p); out.push(p); }
        if (p === doc.body) break;
        p = p.parentElement;
      }
    }
    return out;
  }

  /**
   * 点开"画质/清晰度"开关（档位菜单通常展开后才渲染）。
   *
   * 返回 true 表示找到了开关并点了；调用方应等一小会儿再 `qualities()`。
   */
  function openQualityMenu(doc: Document): boolean {
    var all = doc.querySelectorAll('a,button,li,span,div,em,i,strong,label');
    for (var i = 0; i < all.length; i++) {
      var el = all[i] as HTMLElement;
      var txt = (el.textContent || '').trim();
      if (!txt || txt.length > 8) continue;
      if (!QUALITY_TOGGLE.test(txt)) continue;
      if (classifyLabel(txt)) continue;   // 这本身就是档位，不是开关
      try { el.click(); return true; } catch (e) { /* 下一个 */ }
    }
    return false;
  }

  /* ============================================================
     ⑥ 主隔离流程（幂等，可重复调用）
     ============================================================ */

  var lastStats = { hiddenSiblings: 0, hiddenOverlays: 0, pinned: false, hasVideo: false };

  function isolate(): typeof lastStats {
    var doc = document;
    var video = findMainVideo(doc);
    if (!video) {
      lastStats = { hiddenSiblings: 0, hiddenOverlays: 0, pinned: false, hasVideo: false };
      return lastStats;
    }
    /**
     * 白名单 = 主链（video → body）**加上**画质控件的祖先链。
     * 两条链要一起参与"兄弟屏蔽"与"浮层屏蔽"的 keep 判定，
     * 否则画质控件要么被藏掉（读不到档位），要么被当浮层干掉。
     */
    var chain = collectChain(video, doc);
    var qChain = collectQualityKeepChains(doc);
    var keep: HTMLElement[] = chain.slice();
    for (var qi = 0; qi < qChain.length; qi++) {
      if (keep.indexOf(qChain[qi]) < 0) keep.push(qChain[qi]);
    }
    markChain(keep);
    var hs = hideNonKeepSiblings(keep, doc);
    var ho = hideFloatingOverlays(keep, doc);
    pinVideo(video);
    // 只有主链放开 overflow（画质控件的祖先不需要，放开了反而可能演出滚动条）
    freeAncestorOverflow(chain);
    lastStats = { hiddenSiblings: hs, hiddenOverlays: ho, pinned: true, hasVideo: true };
    return lastStats;
  }

  /* ============================================================
     ⑦ MutationObserver（延迟插入的浮层下一帧就被消灭）
     ============================================================ */

  var pending = false;
  function scheduleIsolate(): void {
    if (pending) return;
    pending = true;
    var run = (): void => {
      pending = false;
      try { isolate(); } catch (e) { /* ignore */ }
    };
    try {
      // rAF 在后台标签页会暂停；用 setTimeout 兜底（后台也要生效）
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(function () { setTimeout(run, 0); });
      } else {
        setTimeout(run, 0);
      }
    } catch (e) { setTimeout(run, 0); }
  }

  function startObserver(): void {
    try {
      var mo = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          var r = records[i];
          if (r.type === 'childList' && (r.addedNodes.length > 0)) { scheduleIsolate(); return; }
          if (r.type === 'attributes') { scheduleIsolate(); return; }
        }
      });
      mo.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class']
      });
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

  /** 按登录态自动升到最高清（已登录含 VIP 档；未登录跳过需登录档） */
  function autoUpgrade(loggedIn: boolean): { ok: boolean; qualityId: string; label: string; error?: string } {
    var qs = readQualities(document);
    if (!qs.length) return { ok: false, qualityId: '', label: '', error: '还没读到清晰度列表' };
    var pick = chooseQuality(qs, loggedIn);
    if (!pick) return { ok: false, qualityId: '', label: '', error: '所有清晰度都需要登录' };
    // 已经是最高可用档且处于选中态：不用点（避免无意义的 DOM 抖动）
    var cur = '';
    for (var i = 0; i < qs.length; i++) { if (qs[i].selected) { cur = qs[i].id; break; } }
    if (cur === pick.id) {
      var lab = '';
      for (var j = 0; j < qs.length; j++) { if (qs[j].id === pick.id) { lab = qs[j].label; break; } }
      return { ok: true, qualityId: pick.id, label: lab };
    }
    return setQuality(pick.id);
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
    setQuality: setQuality,
    openQualityMenu: function () { return openQualityMenu(document); },
    status: function () { return statusOf(document); },
    setVolume: function (v: number) { return setVolume(document, v); },
    unmute: function () { return unmute(document); }
  };

  /* ============================================================
     ⑨ 启动：立刻隔离一次 + 起观察者
     ============================================================ */
  try { isolate(); } catch (e) { /* ignore */ }
  startObserver();
  // 官网的播放器/浮层通常在 1~5 秒后才真正到位，前 8 秒每 400ms 补一次
  var ticks = 0;
  var timer = setInterval(function () {
    ticks++;
    try { isolate(); } catch (e) { /* ignore */ }
    if (ticks >= 20) { clearInterval(timer); }
  }, 400);
})();
