/**
 * **v3.5.1 单测**：主页滚动骨架 + 高帧率补帧保护。
 *
 * 全部离线、零网络。
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FX_SETTINGS,
  FX_SCHEMA_VERSION,
} from '../src/shared/types';
import {
  SMOOTH_MOTION_MAX_SOURCE_FPS,
  describeFps,
  fxToProps,
  isHighFrameSource,
  migrateFxFromDisk,
  normalizeFx,
  smoothMotionTargetFps,
} from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 去掉注释行，只对代码做断言（注释里会写"旧实现"之类的对照文本） */
function codeOnly(src: string): string {
  return src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① 主页滚动：网格行高不溢出
   ============================================================ */

describe('① 应用骨架的行高必须受控（v3.5.1 阻塞级缺陷）', () => {
  const css = read('src/renderer/styles.css');
  const app = read('src/renderer/app/App.tsx');

  it('.app-shell 显式声明 grid-template-rows: minmax(0, 1fr) + overflow: hidden', () => {
    const at = css.indexOf('.app-shell {');
    expect(at).toBeGreaterThan(-1);
    const body = css.slice(at, css.indexOf('}', at));
    expect(body).toContain('grid-template-rows: minmax(0, 1fr)');
    expect(body).toContain('overflow: hidden');
  });

  it('.side 保持 min-height: 0 + overflow: hidden（底脚不许被推出视口）', () => {
    const at = css.indexOf('\n.side {');
    expect(at).toBeGreaterThan(-1);
    const body = css.slice(at, css.indexOf('}', at));
    expect(body).toContain('min-height: 0');
    expect(body).toContain('overflow: hidden');
  });

  it('<main> 带 min-h-0 与 overflow-hidden（flex 子项必须能收缩）', () => {
    expect(app).toMatch(/<main className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden"/);
  });

  it('<section> 带 h-full min-h-0（页面高度锁在内容区）', () => {
    expect(app).toMatch(/<section className="h-full min-h-0 min-w-0 flex-1 overflow-hidden"/);
  });

  it('发现页「继续观看」在 .app-scroll 内部，且不再 shrink-0 钉死顶部', () => {
    const disc = read('src/renderer/app/DiscoverPage.tsx');
    const scrollAt = disc.indexOf('data-role="poster-grid"');
    const resumeAt = disc.indexOf('data-role="resume-row"');
    expect(scrollAt).toBeGreaterThan(-1);
    expect(resumeAt).toBeGreaterThan(scrollAt);
    /** 移入之后不能还有 shrink-0 的继续观看块 */
    expect(disc).not.toMatch(/className="shrink-0 px-6 pt-4" data-role="resume-row"/);
  });

  it('每个列表页都有确定的滚动容器（app-scroll + overflow-y-auto）', () => {
    for (const f of ['DiscoverPage.tsx', 'HistoryPage.tsx', 'QuarkPage.tsx', 'SettingsPanel.tsx']) {
      const src = read(`src/renderer/app/${f}`);
      expect(src, f).toMatch(/className="app-scroll[^"]*overflow-y-auto"/);
    }
  });
});

/* ============================================================
   ② 高帧率片源自动跳过补帧
   ============================================================ */

describe('② 高帧率片源（≥48fps）自动跳过补帧', () => {
  it('阈值是 48', () => {
    expect(SMOOTH_MOTION_MAX_SOURCE_FPS).toBe(48);
  });

  it('isHighFrameSource 边界正确', () => {
    expect(isHighFrameSource(60)).toBe(true);
    expect(isHighFrameSource(50)).toBe(true);
    expect(isHighFrameSource(48)).toBe(true);
    expect(isHighFrameSource(47.9)).toBe(false);
    expect(isHighFrameSource(30)).toBe(false);
    expect(isHighFrameSource(24)).toBe(false);
    expect(isHighFrameSource(NaN)).toBe(false);
    expect(isHighFrameSource(0)).toBe(false);
  });

  it('开关在开 + 60fps 片源 → 落到 audio 直出，不插帧', () => {
    /**
     * v3.8.0：用真补帧档（cinema2x）+ 高帧率片源验证"强制跳过"。
     * 引擎与目标帧率都给了，但 `isHighFrameSource` 会把它压回关闭分支。
     */
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x' },
      60, 'cpu-mci', 120, { width: 1920, height: 1080 }, null,
    );
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
    expect(p['vf']).toBe('');
  });

  it('开关在开 + 24fps 片源 → 真补帧（vf=minterpolate）', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x' },
      24, 'cpu-mci', 48, { width: 1920, height: 1080 }, null,
    );
    expect(String(p['vf'])).toContain('minterpolate');
    expect(p['interpolation']).toBe(false);
    expect(p['video-sync']).toBe('audio');
  });

  it('片源帧率未知（0）时按原开关走（不误跳过）', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x' },
      0, 'cpu-mci', 48, { width: 1920, height: 1080 }, null,
    );
    expect(String(p['vf'])).toContain('minterpolate');
  });

  it('50fps / 60fps / 120fps 全部跳过', () => {
    for (const fps of [50, 59.94, 60, 120]) {
      const p = fxToProps(
        { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x' },
        fps, 'cpu-mci', Math.round(fps * 2), { width: 1920, height: 1080 }, null,
      );
      expect(p['vf'], `${fps}fps`).toBe('');
      expect(p['interpolation'], `${fps}fps`).toBe(false);
    }
  });

  it('describeFps 对高帧率片源说「已是高帧率，无需补帧」而不是「补帧已开」', () => {
    const props = {
      'container-fps': 60,
      'estimated-vf-fps': 60,
      'frame-drop-count': 0,
    };
    const t = describeFps(props, null, true);
    expect(t).toContain('已是高帧率，无需补帧');
    expect(t).not.toContain('补帧已开');
    expect(t).toContain('原片 60.0 fps');
    expect(t).toContain('丢帧 0');
  });

  it('describeFps 对普通片源说「补帧 N fps（+X 帧）」/「未补帧」', () => {
    const props = { 'container-fps': 24, 'frame-drop-count': 0 };
    expect(describeFps({ ...props, 'estimated-vf-fps': 60 }, 'CPU 光流')).toContain('+36.0 帧');
    expect(describeFps({ ...props, 'estimated-vf-fps': 24 }, null)).toContain('未补帧');
  });

  it('smoothMotionTargetFps 对 60fps 源也不再造目标刷新率（无意义）', () => {
    /** 60fps 源在 165Hz 屏：即便补帧开着，也不该锁一个奇怪的刷新率 */
    const t = smoothMotionTargetFps(60, true, 165);
    expect(Number.isFinite(t)).toBe(true);
  });
});

/* ============================================================
   ③ fx:set 只下发变更属性（Diff Apply）
   ============================================================ */

describe('③ fx 热应用只下发变更项', () => {
  /** 复刻 ipc.ts 里的 diff 逻辑（同一份规则，纯函数便于断言） */
  const diffProps = (next: Record<string, unknown>, prev: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next)) if (prev[k] !== v) out[k] = v;
    return out;
  };

  it('只改补帧 → diff 里只有补帧相关项，不含 scaler / sharpen / tone-mapping', () => {
    /**
     * v3.8.0：真补帧走 `vf`（不再改 `interpolation`），所以 diff 里是
     * `vf` + `video-sync`（`interpolation` 本来就是 false，不变就不下发）。
     */
    const prev = fxToProps({ ...DEFAULT_FX_SETTINGS, smoothMotion: 'off' }, 24, 'off', 0, { width: 1920, height: 1080 }, null);
    const next = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x' },
      24, 'cpu-mci', 48, { width: 1920, height: 1080 }, null,
    );
    const d = diffProps(next, prev);
    /** 关闭档与真补帧档的 `video-sync` 都是 `audio`，所以只有 vf 变 */
    expect(Object.keys(d).sort()).toEqual(['vf']);
    expect(d).not.toHaveProperty('scale');
    expect(d).not.toHaveProperty('cscale');
    expect(d).not.toHaveProperty('dscale');
    expect(d).not.toHaveProperty('sharpen');
    expect(d).not.toHaveProperty('tone-mapping');
  });

  it('只改锐化 → diff 里只有 sharpen + glsl-shaders（CAS 着色器）', () => {
    const prev = fxToProps({ ...DEFAULT_FX_SETTINGS, sharpen: 'off' }, 24);
    const next = fxToProps({ ...DEFAULT_FX_SETTINGS, sharpen: 'strong' }, 24);
    const d = diffProps(next, prev);
    /** v3.8.0：锐化同时挂 CAS shader，所以两项都变（shaderDir 为 null 时只有 sharpen） */
    expect(Object.keys(d).sort()).toEqual(['sharpen']);
  });

  it('配置完全不变 → diff 为空（不下发任何属性）', () => {
    const a = fxToProps(DEFAULT_FX_SETTINGS, 24);
    const b = fxToProps(DEFAULT_FX_SETTINGS, 24);
    expect(Object.keys(diffProps(b, a))).toEqual([]);
  });

  it('ipc.ts 里 fx:set 走 diff（不再有全量 applyFx）', () => {
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toContain('applyFxDiff');
    /** 旧的全量函数已删除 */
    expect(ipc).not.toMatch(/const applyFx = async/);
  });
});

/* ============================================================
   ④ 关补帧极速通道
   ============================================================ */

describe('④ 关闭补帧走极速逃生通道', () => {
  const ipc = read('src/main/ipc.ts');

  it('存在 fastDisableSmooth，只发三条最轻的属性', () => {
    const at = ipc.indexOf('private async fastDisableSmooth(');
    expect(at).toBeGreaterThan(-1);
    /** 收到 `const props: Record<string, unknown> = {` 起、到它的 `};` 为止 */
    const propsAt = ipc.indexOf('const props', at);
    const body = ipc.slice(propsAt, ipc.indexOf('};', propsAt) + 2);
    expect(body).toContain('interpolation: false');
    expect(body).toContain("'video-sync': 'audio'");
    expect(body).toContain("'display-fps-override': 0");
    /** 绝不含重建视频链的属性 */
    expect(body).not.toContain('scale:');
    expect(body).not.toContain('sharpen:');
    expect(body).not.toContain('tone-mapping');
  });

  it('走并行 + 1 秒超时（绝不阻塞等 10×400ms 轮询）', () => {
    const at = ipc.indexOf('private async fastDisableSmooth(');
    const body = ipc.slice(at, at + 1600);
    expect(body).toContain('Promise.all');
    expect(body).toMatch(/setTimeout\([\s\S]{0,120}1000\)/);
  });

  it('fx:set 立刻返回（不 await 下发），下发交给串行 worker（v3.8.1 防堵队）', () => {
    const at = ipc.indexOf('set(patch: Partial<FxSettings> | undefined)');
    const endAt = ipc.indexOf('async reset(', at);
    const body = ipc.slice(at, endAt > 0 ? endAt : at + 2200);
    /** ① handler 里绝不能出现 await applyFxDiff（那正是"点了半天没反应"的根因） */
    expect(body).not.toContain('await this.applyFxDiff');
    /** ② 必须立刻返回新 settings（界面拿去做 0ms 乐观更新） */
    expect(body).toContain('return { settings, applied: this.fxLastApplied.applied, failed: this.fxLastApplied.failed }');
    /** ③ 下发交给 worker，且只保留最新一份（合并连点） */
    expect(body).toContain('this.fxPending = { settings, prev }');
    expect(body).toContain('void this.kickWorker()');
    /** ④ worker 里才调 applyFxDiff + applySmoothMotionTarget */
    const wAt = ipc.indexOf('private async kickWorker(');
    expect(wAt).toBeGreaterThan(-1);
    const wBody = ipc.slice(wAt, wAt + 1800);
    expect(wBody).toContain('await this.applyFxDiff(job.settings, job.prev)');
    expect(wBody).toMatch(/if \(job\.settings\.smoothMotion !== 'off'\) \{[\s\S]{0,160}applySmoothMotionTarget\(\)/);
  });

  it('手动切换补帧/引擎时**立刻重置丢帧基线**（解除按钮死锁）', () => {
    const at = ipc.indexOf('set(patch: Partial<FxSettings> | undefined)');
    const body = ipc.slice(at, at + 2200);
    /** 用户点按钮 = 我现在要看这个档，历史累计丢帧一律不参与决策 */
    expect(body).toContain("prev.smoothMotion !== settings.smoothMotion || prev.engine !== settings.engine");
    expect(body).toContain('fxDropBase = null');
  });
});

/* ============================================================
   ⑤ 高丢帧自动熔断
   ============================================================ */

describe('⑤ 高丢帧自动熔断', () => {
  const ipc = read('src/main/ipc.ts');

  it('监视窗口 3 秒、阈值 25 帧', () => {
    expect(ipc).toContain('FX_DROP_WINDOW_MS = 3000');
    expect(ipc).toContain('FX_DROP_THRESHOLD = 25');
  });

  it('只在补帧真的生效时采样（补帧没开就不干活）', () => {
    const at = ipc.indexOf('private startFxDropWatch(');
    const body = ipc.slice(at, at + 2600);
    /**
     * v3.8.0：真补帧不再表现为 `interpolation=true`（那是轻量档），
     * 而是 `vf` 里有 minterpolate。判据改成两者任一存在。
     */
    expect(body).toMatch(/vf|interpolation/);
    /** v4.0.2：`interpolation` / `vf` 都关时才停采样（RIFE 走 vf，不吃 interpolation） */
    expect(body).toMatch(/if \(!interpOn && !vfOn\) \{/);
    /** v4.0.2：滤镜链刚建的前 8 秒只重置基线，不判熔断（init 丢帧不算负载） */
    expect(body).toContain('now - this.fxDropArmAt < 8000');
  });

  it('熔断动作：60 帧先降 2× 影院，再退轻量，最后才落盘 off', () => {
    const at = ipc.indexOf('private async tripFxBreaker(');
    const body = ipc.slice(at, at + 3600);
    /** v3.8.0 逐级降档：fps60 → cinema2x → adaptive → off */
    expect(body).toContain('nextSmoothDowngrade(');
    expect(body).toContain("fx?.set({ smoothMotion: 'cinema2x' })");
    /**
     * v4.2.5：退 adaptive 时必须同时把 engine 改成 gpu-smooth，
     * 否则 `adaptive + cpu-mci` 会继续按真补帧算目标帧率 → 熔断死循环。
     */
    expect(body).toContain("fx?.set({ smoothMotion: 'adaptive', engine: 'gpu-smooth' })");
    expect(body).toContain("applyFxProps({ smoothMotion: 'adaptive', engine: 'gpu-smooth' })");
    expect(body).toContain('applyFxProps');
    /** 最终撑不住才关 */
    expect(body).toContain("fx?.set({ smoothMotion: 'off' })");
    expect(body).toContain('fastDisableSmooth()');
    expect(body).toContain('已自动关闭补帧');
  });

  it('起播与用户切换补帧两处都挂监视（任何非 off 档）', () => {
    /** v4.0.0：起播那一路搬进了 syncFxForCurrentMedia，变量名 cur0 */
    expect(ipc).toMatch(/armFxDropWatch\(cur0\.smoothMotion !== 'off' && !isHighFrameSource\(sFps\)\)/);
    /** v3.8.1：开关监视搬到 worker 里（`job.settings`），语义不变 */
    expect(ipc).toMatch(/armFxDropWatch\(job\.settings\.smoothMotion !== 'off' && !isHighFrameSource\(srcFps\)\)/);
  });

  it('熔断后不会连锁触发（幂等）', () => {
    const at = ipc.indexOf('private async tripFxBreaker(');
    const body = ipc.slice(at, at + 3600);
    expect(body).toMatch(/fxBreakerTripped\)\s*return;/);
    expect(body).toContain('fxBreakerTripped = true;');
  });
});

/* ============================================================
   ⑥ FX_SCHEMA_VERSION 升到 3：旧配置安全重置
   ============================================================ */

describe('⑥ 旧配置安全重置', () => {
  /**
   * v4.2.1：schemaVersion 4 → **5**。
   *
   * 上一轮 `verify:silent` 会把用户真机 `fx-settings.json` 写成
   * "锐化 + 补帧 + 超分全开"（测试污染），升版本号让它在启动时一次性
   * 整份重置为默认全关态。断言口径随之升级。
   */
  it('FX_SCHEMA_VERSION 已是 5，默认 smoothMotion 是 off', () => {
    expect(FX_SCHEMA_VERSION).toBe(5);
    expect(DEFAULT_FX_SETTINGS.smoothMotion).toBe('off');
    expect(DEFAULT_FX_SETTINGS.schemaVersion).toBe(5);
  });

  it('读到 v2（可能卡在 smoothMotion:on）→ 整份重置为默认流畅态', () => {
    const old = {
      smoothMotion: 'light',
      sharpen: 'strong',
      scaleQuality: 'extreme',
      deband: true,
      colorStyle: 'vivid',
      hdrAuto: false,
      schemaVersion: 2,
    };
    const m = migrateFxFromDisk(old);
    expect(m.migrated).toBe(true);
    expect(m.settings.smoothMotion).toBe('off');
    expect(m.settings.schemaVersion).toBe(5);
    /** 不保留旧的高负载选项 */
    expect(m.settings.scaleQuality).toBe(DEFAULT_FX_SETTINGS.scaleQuality);
    expect(m.settings.sharpen).toBe(DEFAULT_FX_SETTINGS.sharpen);
  });

  it('读到 v4（被上轮测试污染）→ 同样整份重置为全关（v4.2.1）', () => {
    const dirty = {
      smoothMotion: 'fps60',
      sharpen: 'strong',
      scaleQuality: 'extreme',
      deband: true,
      colorStyle: 'warm',
      hdrAuto: true,
      schemaVersion: 4,
    };
    const m = migrateFxFromDisk(dirty);
    expect(m.migrated).toBe(true);
    expect(m.settings.smoothMotion).toBe('off');
    expect(m.settings.sharpen).toBe('off');
    expect(m.settings.scaleQuality).toBe('eco');
    expect(m.settings.schemaVersion).toBe(5);
  });

  it('读到当前版本且合法 → 原样保留（不重复重置）', () => {
    const cur = { ...DEFAULT_FX_SETTINGS, smoothMotion: 'fps60' as const, schemaVersion: 5 };
    const m = migrateFxFromDisk(cur);
    expect(m.migrated).toBe(false);
    expect(m.settings.smoothMotion).toBe('fps60');
  });

  it('**旧档位名在同一 schemaVersion 下也被平滑迁移**（v3.8.0 不重置用户配置）', () => {
    /** 盘上是 `light`（v3.7.x）但版本号相同 → 不该整份重置，只换名 */
    const cur = { ...DEFAULT_FX_SETTINGS, smoothMotion: 'light', sharpen: 'strong', schemaVersion: 5 };
    const m = migrateFxFromDisk(cur);
    expect(m.migrated).toBe(false);
    expect(m.settings.smoothMotion).toBe('cinema2x');
    /** 其它字段不能被顺手清掉 */
    expect(m.settings.sharpen).toBe('strong');
  });

  it('脏数据也能规整成合法配置（不抛）', () => {
    const m = normalizeFx({ smoothMotion: 'maybe', sharpen: 42, scaleQuality: null });
    expect(m.smoothMotion).toBe('off');
    expect(m.schemaVersion).toBe(FX_SCHEMA_VERSION);
  });

  it('fx-store 用 migrateFxFromDisk 加载（不是直接 normalize）', () => {
    const store = read('src/main/stage/fx-store.ts');
    expect(store).toMatch(/migrateFxFromDisk\(/);
  });
});

/* ============================================================
   ⑦ HUD 兜底值与防覆盖锁
   ============================================================ */

describe('⑦ HUD 不再把状态弹回旧值', () => {
  const hud = read('src/renderer/hud/Hud.tsx');

  it('补帧开关兜底值是 off（不是 on）', () => {
    expect(hud).toContain("cur={fxState?.smoothMotion ?? 'off'}");
    expect(hud).not.toContain("cur={fxState?.smoothMotion ?? 'on'}");
  });

  it('2 秒轮询带防覆盖锁：本地改动 3 秒内不回写', () => {
    expect(hud).toContain('fxLocalEditAt');
    expect(hud).toMatch(/Date\.now\(\) - fxLocalEditAt\.current < 3000/);
    /** 轮询里的写入必须受 fresh 保护 */
    expect(hud).toMatch(/if \(s && !fresh\) setFxState\(s\);/);
  });

  it('applyFx 先打锁再乐观翻转，且**成功后不解锁**（v3.8.1）', () => {
    const at = hud.indexOf('const applyFx = ');
    const body = hud.slice(at, at + 1400);
    const lockAt = body.indexOf('fxLocalEditAt.current = Date.now();');
    const setAt = body.indexOf('setFxState((old)');
    expect(lockAt).toBeGreaterThan(-1);
    expect(lockAt).toBeLessThan(setAt);
    /**
     * ⚠ v3.8.1 起**不允许**在成功回调里清锁：
     * 清了之后 2 秒轮询立刻又把状态覆盖回去，用户看到刚点亮的胶囊被灭掉。
     * 锁必须保持满 3 秒（由 `tick()` 的时间比较负责）。
     */
    expect(body).not.toContain('fxLocalEditAt.current = 0;');
    /** 但主进程主动推 evt:fx（权威改写）时必须解锁并采纳 */
    expect(hud).toContain('window.hud.onFx');
    expect(hud).toContain('fxLocalEditAt.current = 0;');
  });
});

/* ============================================================
   ⑧ 换档后播放头贴片尾的兜底（真机：134.3s → 6168.5s/6172.5s）
   ============================================================ */

describe('⑧ 换档后播放头贴片尾的兜底', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));
  const setQ = (): string => {
    const at = ipc.indexOf('async setQuarkQuality(');
    return at < 0 ? '' : ipc.slice(at, at + 3200);
  };

  it('有一条延后复核（首次核对只能看到 seek 刚落下）', () => {
    expect(setQ()).toContain('const guard = setTimeout(');
    expect(setQ()).toMatch(/\}, 2500\);/);
  });

  it('只在「目标不在片尾、播放头却在片尾」时触发', () => {
    expect(setQ()).toContain('const nearEnd = (t: number): boolean => t >= dur * 0.95;');
    expect(setQ()).toContain('if (nearEnd(pos) || !nearEnd(st)) return;');
  });

  it('拉回目标位置并解除暂停（mpv 在 EOF 会自己 pause）', () => {
    const body = setQ();
    const seekAt = body.indexOf('await this.mpv.seek(pos);', body.indexOf('拉回'));
    const unpauseAt = body.indexOf('await this.mpv.setPaused(false);', body.indexOf('拉回'));
    expect(seekAt).toBeGreaterThan(-1);
    expect(unpauseAt).toBeGreaterThan(seekAt);
  });

  it('定时器 unref，不拖住进程退出', () => {
    expect(setQ()).toContain('guard.unref?.();');
  });
});
