import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(__dirname, '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

describe('Phase 5 · CCTV EmbedEngine / PageIsolator / LiveService 加固与瘦身', () => {
  it('embed-engine 已彻底移除无效的 CDP debugger.attach 与重复内联 JS', () => {
    const src = read('src/main/cctv/embed-engine.ts');
    expect(src).not.toContain('installMainWorldFlashKill');
    expect(src).not.toContain('debugger.attach');
    expect(src).not.toContain('flashKillReady');
    expect(src).not.toContain('PLAY_ACTIVE_VIDEO_JS');
  });

  it('embed-engine before-input-event 仅处理无修饰键的 keyDown', () => {
    const src = read('src/main/cctv/embed-engine.ts');
    const at = src.indexOf("wc.on('before-input-event'");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 500);
    expect(body).toContain("if (input.type !== 'keyDown') return;");
    expect(body).toContain('if (input.alt || input.control || input.meta) return;');
  });

  it('embed-engine load() 不再静默吞掉非 ERR_ABORTED 导航错误并清理 committed 定时器/监听', () => {
    const src = read('src/main/cctv/embed-engine.ts');
    const at = src.indexOf('async load(opts: LoadOptions)');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 3600);
    expect(body).toContain('ERR_ABORTED');
    expect(body).toContain('if (navError) throw navError;');
    expect(body).toContain('clearTimeout(timer)');
    expect(body).toContain('cleanupCommit()');
  });

  it('embed-engine startStatsWatch 防重入、换台重置 lastStatsKey、黑屏/无帧写粘滞且 stop/dispose 对称清定时器', () => {
    const src = read('src/main/cctv/embed-engine.ts');
    expect(src).toContain('private statsBusy = false;');
    expect(src).toContain('if (this.statsBusy) return;');
    expect(src).toContain('private lastStatsKey = \'\';');
    expect(src).toContain('this.restrictedLatch = msg;');

    const stopAt = src.indexOf('async stop(): Promise<void>');
    const stopBody = src.slice(stopAt, stopAt + 450);
    expect(stopBody).toContain('this.stopUnmuteGuard();');
    expect(stopBody).toContain('this.stopBlackoutFuse();');
    expect(stopBody).toContain('this.stopStatsWatch();');

    const dispAt = src.indexOf('async dispose(): Promise<void>');
    const dispBody = src.slice(dispAt, dispAt + 450);
    expect(dispBody).toContain('this.stopUnmuteGuard();');
    expect(dispBody).toContain('this.stopBlackoutFuse();');
    expect(dispBody).toContain('this.stopStatsWatch();');
  });

  it('embed-engine injectAll 同 docSeq 并发去重，forceIsolate 真调 isolate，并暴露 toggleMute', () => {
    const src = read('src/main/cctv/embed-engine.ts');
    expect(src).toContain('private injectInflight: Promise<void> | null = null;');
    expect(src).toContain('if (this.injectInflight && this.injectInflightDocSeq === myDoc)');

    const fiAt = src.indexOf('async forceIsolate()');
    expect(fiAt).toBeGreaterThan(-1);
    expect(src.slice(fiAt, fiAt + 220)).toContain("return this.callIsolator('isolate');");

    const tmAt = src.indexOf('async toggleMute()');
    expect(tmAt).toBeGreaterThan(-1);
    expect(src.slice(tmAt, tmAt + 320)).toContain("this.callIsolator<boolean | null>('toggleMute')");
  });

  it('live-service start() 严格幂等，且 autoUpgradeAfterPlay 采用 upgradeSeq 令牌可被切台/停播取消', () => {
    const src = read('src/main/cctv/live-service.ts');
    const startAt = src.indexOf('start(): void {');
    expect(startAt).toBeGreaterThan(-1);
    expect(src.slice(startAt, startAt + 120)).toContain('if (this.started) return;');

    expect(src).toContain('private upgradeSeq = 0;');
    expect(src).not.toContain('private upgrading = false;');
    const upAt = src.indexOf('private async autoUpgradeAfterPlay()');
    expect(upAt).toBeGreaterThan(-1);
    const upBody = src.slice(upAt, upAt + 800);
    expect(upBody).toContain('const seq = ++this.upgradeSeq;');
    expect(upBody).toContain('seq !== this.upgradeSeq');
  });

  it('page-isolator 修复 probeFrame 高度比例、html/body overflow 冲突、snapshot 双扫、浮层循环内重复查 video 与手势锁死', () => {
    const src = read('src/main/cctv/page-isolator.ts');
    // probeFrame 用 w * (videoHeight / videoWidth) 而非 90 * ...
    expect(src).toContain('Math.round(w * (v.videoHeight / v.videoWidth))');
    expect(src).not.toContain('Math.round(90 * (v.videoHeight / v.videoWidth))');

    // freeAncestors 跳过 html/body 的 overflow 重置
    const faAt = src.indexOf('function freeAncestors(');
    expect(faAt).toBeGreaterThan(-1);
    expect(src.slice(faAt, faAt + 700)).toContain("if (root && (prop === 'overflow' || prop === 'overflow-x' || prop === 'overflow-y')) continue;");

    // snapshot 只调一次 readQualities 并传给 statusOf
    const snapAt = src.indexOf('function snapshot()');
    expect(snapAt).toBeGreaterThan(-1);
    const snapBody = src.slice(snapAt, snapAt + 500);
    expect(snapBody).toContain('var rawQs = readQualities(document);');
    expect(snapBody).toContain('var st = statusOf(document, rawQs);');

    // hideFloatingOverlays 在循环外先算 mainVid
    const hoAt = src.indexOf('function hideFloatingOverlays(');
    expect(hoAt).toBeGreaterThan(-1);
    const hoBody = src.slice(hoAt, hoAt + 700);
    expect(hoBody.indexOf('var mainVid = findMainVideo(doc);')).toBeLessThan(hoBody.indexOf('for (var i = 0;'));

    // 不再有永久锁死的 hadUserGesture 布尔
    expect(src).not.toContain('var hadUserGesture = false;');
    expect(src).toContain('var lastGestureAt = 0;');
  });

  it('编译产物 dist/cctv/page-isolator.js 暴露 playActive/togglePause/isPaused/toggleMute/hasDecodedFrame 且 probeFrame 16:9 尺寸为 160x90', () => {
    const compiled = read('dist/cctv/page-isolator.js');
    let canvasSize = { w: 0, h: 0 };
    const fakeVideo = {
      tagName: 'VIDEO',
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
      paused: false,
      muted: false,
      volume: 1,
      currentTime: 5,
      clientWidth: 1280,
      clientHeight: 720,
      style: {
        getPropertyValue: () => '',
        getPropertyPriority: () => '',
        setProperty: () => { /* */ },
      },
      parentElement: null as unknown,
      hasAttribute: () => false,
      setAttribute: () => { /* */ },
      removeAttribute: () => { /* */ },
      play: () => { fakeVideo.paused = false; return Promise.resolve(); },
      pause: () => { fakeVideo.paused = true; },
    };
    const fakeDoc = {
      head: { appendChild: () => { /* */ } },
      body: {
        tagName: 'BODY',
        style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty: () => { /* */ }, background: '', overflow: '' },
        innerText: '',
        parentElement: null,
        children: [],
        hasAttribute: () => false,
        setAttribute: () => { /* */ },
      },
      documentElement: {
        tagName: 'HTML',
        style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty: () => { /* */ }, background: '' },
      },
      getElementById: () => null,
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          const c = {
            _w: 0,
            _h: 0,
            get width() { return this._w; },
            set width(v: number) { this._w = v; canvasSize.w = v; },
            get height() { return this._h; },
            set height(v: number) { this._h = v; canvasSize.h = v; },
            getContext: () => ({
              drawImage: () => { /* */ },
              getImageData: (_x: number, _y: number, w: number, h: number) => ({
                data: new Uint8ClampedArray(w * h * 4).fill(120),
              }),
            }),
          };
          return c;
        }
        return { id: '', textContent: '' };
      },
      querySelectorAll: (sel: string) => (sel === 'video' ? [fakeVideo] : []),
      querySelector: () => null,
      addEventListener: () => { /* */ },
    };
    fakeVideo.parentElement = fakeDoc.body;

    const sandbox: Record<string, unknown> = {
      window: null as unknown,
      document: fakeDoc,
      console,
      setInterval: () => 1,
      clearInterval: () => { /* */ },
      setTimeout: () => 1,
      clearTimeout: () => { /* */ },
      performance: { now: () => 1000 },
      Set,
      Array,
      Math,
      Date,
      Number,
      String,
      Object,
      RegExp,
      MutationObserver: class { observe() { /* */ } disconnect() { /* */ } },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(compiled, sandbox);

    const api = (sandbox as { __SBX__?: Record<string, (...a: unknown[]) => unknown> }).__SBX__!;
    expect(api).toBeTruthy();
    expect(api.hasDecodedFrame!()).toBe(true);
    expect(api.isPaused!()).toBe(false);
    expect(api.togglePause!()).toBe(true);
    expect(api.isPaused!()).toBe(true);
    expect(api.togglePause!()).toBe(false);
    expect(api.toggleMute!()).toBe(true);
    expect(api.toggleMute!()).toBe(false);
    expect(api.playActive!()).toBe(true);

    const probe = api.probeFrame!() as { ok: boolean; nonBlackRatio: number };
    expect(probe.ok).toBe(true);
    expect(canvasSize).toEqual({ w: 160, h: 90 });
    expect(probe.nonBlackRatio).toBeGreaterThan(0.99);
  });
});
