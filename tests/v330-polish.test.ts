/**
 * L1 单测：**v3.3.0 4 路并发预读 / 补帧与画质增强 / 画质档合并 / 单击暂停**。
 *
 * 这一组全是"少接一根线就静默失效"的错，只有真机才看得出来：
 *  · 预读不开 → 上游永远 1 路 → 4K 卡顿
 *  · 转码档不补拉 → 画质菜单永远 1 项 → 「切流畅档」点了没反应
 *  · 单击延迟 → 用户感觉慢半拍
 *  · 双击不还原 → 双击进全屏后视频自己停住
 */
import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_FX_SETTINGS, FX_SCHEMA_VERSION, SHARPEN_VALUE, SCALE_KERNELS, COLOR_STYLE_PARAMS,
  type FxSettings,
} from '../src/shared/types';
import { fxToProps, normalizeFx, migrateFxFromDisk, patchFx, describeFps, FX_VERIFY_PROPS, smoothMotionTargetFps } from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① 4 路并发预读
   ============================================================ */

describe('4 路并发预读：常量与实现', () => {
  const c = read('src/shared/constants.ts');
  const proxy = read('src/main/quark/stream-proxy.ts');

  it('并发上限是 4（不再是 2），且有降级到 2 的常量', () => {
    expect(c).toMatch(/QUARK_MAX_CONCURRENCY = 4/);
    expect(c).toMatch(/QUARK_THROTTLED_CONCURRENCY = 2/);
    /**
     * 预读窗口 32 × 4 MiB = 128 MiB（v3.3.0 真机调优）。
     * 5 片时 4K 原盘五秒就吃光，之后回落成单路按需取数 ——
     * 真机采样 inflight 峰值只有 2。32 片让 4 路能持续跑在播放前面。
     */
    expect(c).toMatch(/STREAM_PREFETCH_CHUNKS = 32/);
    /**
     * 分片必须与缓存块（4 MiB）**同尺寸**：8 MiB 时一个预读任务要串行
     * 两次 acquire（`fetchWithConcurrency` 一次只取一个 chunk），
     * 4 路并发退化成 ~2 路；真机还实测到夸克 CDN 对 8 MiB Range
     * 长时间不返包（cacheBytes 卡死、连丢 30 帧）。
     */
    expect(c).toMatch(/STREAM_PREFETCH_CHUNK_BYTES = 4 \* 1024 \* 1024/);
  });

  it('代理真的有并发预读（restartPrefetch + runPrefetch）', () => {
    expect(proxy).toContain('private restartPrefetch(');
    expect(proxy).toContain('private async runPrefetch(');
    expect(proxy).toContain('private async prefetchOne(');
    expect(proxy).toContain('STREAM_PREFETCH_CHUNKS');
  });

  it('每个新 Range 请求都会重启预读（seek 立刻改道）', () => {
    const at = proxy.indexOf('this.restartPrefetch(s, start)');
    expect(at).toBeGreaterThan(-1);
    /** 必须在 setPlayhead 之后（播放点先更新，预读才按新位置算） */
    const headAt = proxy.indexOf('s.cache.setPlayhead(start)');
    expect(headAt).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(headAt);
  });

  it('重启预读会先 abort 上一组（旧位置的 4 路立刻让出名额）', () => {
    const at = proxy.indexOf('private restartPrefetch(');
    const body = proxy.slice(at, at + 1400);
    expect(body).toContain('prev.abort()');
  });

  it('顺播的 Range **不**重启预读（v3.3.0 真机最深的一个坑）', () => {
    /**
     * mpv 顺播时每隔几百毫秒就发一个新 Range。旧实现每个 Range 都
     * abort + 重启整组预读 —— 4 路刚铺开就被掐掉，真机采样
     * `inflight` 峰值只有 2、带宽 5 MB/s（4K 原盘要 8~11 MB/s）。
     * 现在只有位移超过一个预读窗口才改道。
     */
    const at = proxy.indexOf('private restartPrefetch(');
    const body = proxy.slice(at, at + 1400);
    expect(body).toContain('s.prefetchFrom');
    expect(body).toMatch(/STREAM_PREFETCH_CHUNKS\s*\*\s*STREAM_PREFETCH_CHUNK_BYTES/);
    expect(body).toMatch(/return;/);
  });

  it('预读是**滚动**的（铺完一批继续从播放头往前铺，不是只跑一轮）', () => {
    const at = proxy.indexOf('private async runPrefetch(');
    const end = proxy.indexOf('private async prefetchOne(', at);
    const body = proxy.slice(at, end > at ? end : at + 4200);
    expect(body).toContain('for (;;)');
    expect(body).toContain('cursor = next');
    /** 到片尾回卷到播放头，不然会一直往片尾之外走然后退出 */
    expect(body).toContain('currentPlayhead()');
  });

  it('上游 403/429 触发降并发而不是死锁', () => {
    expect(proxy).toContain('private throttle(');
    expect(proxy).toContain('this.throttle(`HTTP ${r.status}`)');
    /** 冷却后自动恢复 4 路 */
    expect(proxy).toContain('private refreshThrottle(');
    expect(proxy).toContain('this.effectiveMax = QUARK_MAX_CONCURRENCY');
  });

  it('acquire 用 effectiveMax（而不是写死的常量）', () => {
    const at = proxy.indexOf('private async acquire(');
    const body = proxy.slice(at, at + 700);
    expect(body).toContain('this.active < this.effectiveMax');
    expect(body).not.toContain('this.active < QUARK_MAX_CONCURRENCY');
  });

  it('会话销毁时也 abort 预读', () => {
    const at = proxy.indexOf('async destroySession(');
    const body = proxy.slice(at, at + 600);
    expect(body).toContain('this.prefetchers.get(token)');
    expect(body).toContain('pf.abort()');
  });

  it('状态里如实暴露并发路数与累计下载字节', () => {
    expect(proxy).toContain('maxConcurrency: this.effectiveMax');
    expect(proxy).toContain('downloadBytes: this.downloadBytes');
    expect(proxy).toContain('this.downloadBytes += r.body.length');
  });
});

/* ============================================================
   ② 补帧 / 画质增强的 mpv 属性映射
   ============================================================ */

describe('画面增强：档位 → mpv 属性', () => {
  /**
   * ⚠ **v3.8.0 起补帧语义变了**：真补帧走 `vf=minterpolate`（帧率真的上升），
   * 不再是 `display-resample + interpolation` 的时域重采样。
   * 旧断言（补帧开 = display-resample）保护的是"开关点了要有反应"这个意图，
   * 现在由下面两条等价覆盖：
   *  · 真补帧档（cinema2x/fps60）→ `vf` 里出现 minterpolate，且 `video-sync=audio`；
   *  · 轻量档（adaptive）→ 仍是 display-resample + interpolation=true（旧行为保留）。
   */
  it('真补帧档：vf=minterpolate + video-sync=audio + interpolation=false', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x' },
      24, 'cpu-mci', 48, { width: 1920, height: 1080 }, null,
    );
    expect(String(p['vf'])).toContain('minterpolate');
    expect(String(p['vf'])).toContain('fps=48');
    expect(p['video-sync']).toBe('audio');
    /**
     * ⚠ `interpolation` 必须是 **boolean**，不能是字符串 `'yes'`（v3.3.0 真机实测）：
     * `set_property interpolation 'yes'` 被接受但回读恒为 false，
     * 用户看到"补帧开关点了没反应"。`true` / `false` 才能真的生效。
     */
    expect(p['interpolation']).toBe(false);
  });

  it('轻量档：display-resample + interpolation(true) + tscale=linear（旧重采样行为保留给 4K/核显）', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'adaptive' },
      24, 'cpu-smooth', 0, { width: 1920, height: 1080 }, null,
    );
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
    expect(p['tscale']).toBe('linear');
    /** 轻量档必须清空 vf（否则滤镜链还在跑） */
    expect(p['vf']).toBe('');
  });

  it('补帧关：audio + interpolation(false)（原生帧率直出）', () => {
    const p = fxToProps({ ...DEFAULT_FX_SETTINGS, smoothMotion: 'off' });
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
    expect(p['vf']).toBe('');
  });

  it('锐化四档映射到 0 / 0.35 / 0.7 / 1.1', () => {
    expect(SHARPEN_VALUE.off).toBe(0);
    expect(SHARPEN_VALUE.light).toBe(0.35);
    expect(SHARPEN_VALUE.standard).toBe(0.7);
    expect(SHARPEN_VALUE.strong).toBe(1.1);
    for (const [lv, v] of Object.entries(SHARPEN_VALUE)) {
      const p = fxToProps({ ...DEFAULT_FX_SETTINGS, sharpen: lv as never });
      expect(p['sharpen']).toBe(v);
    }
  });

  it('超分三档分别映射 scale/cscale/dscale', () => {
    const eco = fxToProps({ ...DEFAULT_FX_SETTINGS, scaleQuality: 'eco' });
    expect(eco['scale']).toBe('bilinear');
    expect(eco['cscale']).toBe('bilinear');
    expect(eco['dscale']).toBe('bilinear');

    const cinema = fxToProps({ ...DEFAULT_FX_SETTINGS, scaleQuality: 'cinema' });
    expect(cinema['scale']).toBe('spline36');
    expect(cinema['dscale']).toBe('mitchell');

    const extreme = fxToProps({ ...DEFAULT_FX_SETTINGS, scaleQuality: 'extreme' });
    expect(extreme['scale']).toBe('ewa_lanczossharp');
    expect(extreme['cscale']).toBe('spline36');
    expect(SCALE_KERNELS.extreme.dscale).toBe('mitchell');
  });

  it('去色带 / 色彩 / HDR 都有对应属性', () => {
    const on = fxToProps({ ...DEFAULT_FX_SETTINGS, deband: true, colorStyle: 'vivid', hdrAuto: true });
    expect(on['deband']).toBe('yes');
    expect(on['contrast']).toBe(COLOR_STYLE_PARAMS.vivid.contrast);
    expect(on['saturation']).toBe(COLOR_STYLE_PARAMS.vivid.saturation);
    expect(on['tone-mapping']).toBe('bt.2446a');
    /** v3.3.1：动态峰值一律关（SDR 输出上只白烧 GPU） */
    expect(on['hdr-compute-peak']).toBe('no');

    const off = fxToProps({ ...DEFAULT_FX_SETTINGS, deband: false, colorStyle: 'natural', hdrAuto: false });
    expect(off['deband']).toBe('no');
    expect(off['contrast']).toBe(0);
    expect(off['saturation']).toBe(0);
    expect(off['tone-mapping']).toBe('spline');
  });

  it('⚠ target-colorspace-hint 永远是 no（DV 黑屏根因）', () => {
    /**
     * v3.3.0 在这里给 `yes`，等于在 SDR 桌面上给 DV 片强开 HDR 交换链
     * → D3D11 flip model 把帧塞进硬件覆盖层，桌面 CopyFromScreen 抓到纯黑，
     * **用户肉眼看到的也是黑屏**。任何档位都不许再开。
     */
    for (const hdrAuto of [true, false]) {
      for (const smoothMotion of ['off', 'cinema2x', 'fps60', 'adaptive'] as const) {
        const p = fxToProps({ ...DEFAULT_FX_SETTINGS, hdrAuto, smoothMotion });
        expect(p['target-colorspace-hint']).toBe('no');
        expect(p['hdr-compute-peak']).toBe('no');
      }
    }
  });

  it('每个档位都会生成全部校验属性（真机回读清单一致）', () => {
    /**
     * v3.8.0：`glsl-shaders` 只有拿到 shaderDir 时才下发（目录不存在就不发，
     * 避免 mpv 收到指向空路径的列表）。所以这里带一个假目录，覆盖全清单。
     */
    const p = fxToProps(DEFAULT_FX_SETTINGS, 0, 'off', 0, { width: 0, height: 0 }, 'C:/shaders');
    for (const name of FX_VERIFY_PROPS) expect(p[name], name).toBeDefined();
  });

  it('默认配置：补帧关、超分省电、HDR 开（只做 tone-mapping）、其余关/原色', () => {
    /**
     * v3.3.1 手术：v3.3.0 的「补帧开 + 影院超分」在 165Hz + 4K 上
     * 3 秒丢 15 帧（用户体感"播放发卡"）。出厂一律轻载，
     * 要画质由用户在「增强」面板自己开，选择会被记住。
     */
    expect(DEFAULT_FX_SETTINGS.smoothMotion).toBe('off');
    expect(DEFAULT_FX_SETTINGS.scaleQuality).toBe('eco');
    expect(DEFAULT_FX_SETTINGS.hdrAuto).toBe(false);
    expect(DEFAULT_FX_SETTINGS.sharpen).toBe('off');
    expect(DEFAULT_FX_SETTINGS.deband).toBe(false);
    expect(DEFAULT_FX_SETTINGS.colorStyle).toBe('natural');
    expect(DEFAULT_FX_SETTINGS.schemaVersion).toBe(FX_SCHEMA_VERSION);
  });
});

describe('画面增强：配置规整与持久化', () => {
  it('脏数据一律回落默认值（绝不把非法档位喂给 mpv）', () => {
    const bad = normalizeFx({ smoothMotion: 'maybe', sharpen: 99, scaleQuality: null, deband: 'yes', colorStyle: {}, hdrAuto: 1 });
    expect(bad).toEqual(DEFAULT_FX_SETTINGS);
  });

  it('合法值原样保留（并补上 schemaVersion + v3.8.0 新字段默认值）', () => {
    const ok: FxSettings = {
      smoothMotion: 'off', sharpen: 'strong', scaleQuality: 'extreme',
      deband: true, colorStyle: 'warm', hdrAuto: false,
    };
    expect(normalizeFx(ok)).toEqual({
      ...ok,
      /** v3.8.0 新增：引擎偏好默认自动、帧率浮标默认关 */
      engine: DEFAULT_FX_SETTINGS.engine,
      fpsOsd: DEFAULT_FX_SETTINGS.fpsOsd,
      schemaVersion: FX_SCHEMA_VERSION,
    });
  });

  it('⚠ 旧版重负载配置（无 schemaVersion）整份重置为轻载默认', () => {
    /**
     * 真机事故复盘：v3.3.0 把 `{smoothMotion:'on', scaleQuality:'cinema'}`
     * 写进了 `userData/fx-settings.json`。如果 v3.3.1 只改
     * `DEFAULT_FX_SETTINGS`，老用户读到的仍是那套重配置 —— 等于没修。
     */
    const legacy = {
      smoothMotion: 'light', sharpen: 'off', scaleQuality: 'cinema',
      deband: false, colorStyle: 'natural', hdrAuto: false,
    };
    const m = migrateFxFromDisk(legacy);
    expect(m.migrated).toBe(true);
    expect(m.settings.smoothMotion).toBe('off');
    expect(m.settings.scaleQuality).toBe('eco');
    expect(m.settings.schemaVersion).toBe(FX_SCHEMA_VERSION);
  });

  it('已是当前版本的配置不会被误迁移（用户自己选的影院档要保住）', () => {
    const vCur = {
      smoothMotion: 'fps60', sharpen: 'strong', scaleQuality: 'cinema',
      deband: true, colorStyle: 'vivid', hdrAuto: false, schemaVersion: FX_SCHEMA_VERSION,
    };
    const m = migrateFxFromDisk(vCur);
    expect(m.migrated).toBe(false);
    /** v3.8.0：`fps60` 就是新档位名，原样保住 */
    expect(m.settings.smoothMotion).toBe('fps60');
    expect(m.settings.scaleQuality).toBe('cinema');
    expect(m.settings.sharpen).toBe('strong');
  });

  it('patchFx 只覆盖给出的字段', () => {
    const base = DEFAULT_FX_SETTINGS;
    const next = patchFx(base, { sharpen: 'light' });
    expect(next.sharpen).toBe('light');
    expect(next.smoothMotion).toBe(base.smoothMotion);
    expect(next.scaleQuality).toBe(base.scaleQuality);
  });

  it('FxStore 落盘到 fx-settings.json 且能读回（原子替换）', () => {
    const store = codeOnly(read('src/main/stage/fx-store.ts'));
    expect(store).toContain("join(opts.userDataDir, 'fx-settings.json')");
    expect(store).toContain('renameSync');
    expect(store).toContain('patchFx');
    /** 坏文件改名保留，不删 */
    expect(store).toContain(".bad");
  });
});

describe('帧率白话文案', () => {
  it('补帧目标：能整除才降档，绝不锁非约数（v3.3.1）', () => {
    /**
     * v3.3.0 硬锁 48Hz：165Hz 屏上 48 不是约数，DWM 每 8 个周期才凑齐，
     * 卡顿比不补帧还明显。现在的规则是"只在能整除时才动"。
     */
    /** 关补帧 → 一律不覆盖 */
    expect(smoothMotionTargetFps(24, false, 165)).toBe(0);
    /** 165Hz / 24fps：165、82.5、55、33 都不是 24 的整数倍 → 不覆盖 */
    expect(smoothMotionTargetFps(24, true, 165)).toBe(0);
    expect(smoothMotionTargetFps(23.976, true, 165)).toBe(0);
    /** 120Hz / 24fps：120 = 5×24，且 ≥ 2×24 → 取 120 */
    expect(smoothMotionTargetFps(24, true, 120)).toBe(120);
    /** 144Hz / 24fps：144 = 6×24，但 144/3 = 48 = 2×24 更轻 → 取 48 */
    expect(smoothMotionTargetFps(24, true, 144)).toBe(48);
    /** 60Hz / 30fps：60 = 2×30 → 取 60 */
    expect(smoothMotionTargetFps(30, true, 60)).toBe(60);
    /** 60Hz / 24fps：60 不是 24 的整数倍 → 不覆盖 */
    expect(smoothMotionTargetFps(24, true, 60)).toBe(0);
    /** 未知/异常输入不覆盖 */
    expect(smoothMotionTargetFps(0, true, 165)).toBe(0);
    expect(smoothMotionTargetFps(NaN, true, 165)).toBe(0);
    expect(smoothMotionTargetFps(24, true, 0)).toBe(0);
  });

  /**
   * ⚠ **v3.8.0 重写了这条文案**：旧版拿 `display-fps`（显示器刷新率）当
   * "显示 x fps"，用户一眼看出是假的（165Hz 屏永远显示 165，跟补帧无关）。
   * 现在只认 `container-fps` 与 `estimated-vf-fps`，并给出 `+X 帧` 增量。
   * 下面 5 条按新语义覆盖同一批场景（"别编造"这个意图完全保留）。
   */
  it('片源 24 → 补帧 60（+36 帧 · 引擎）· 丢帧 0', () => {
    const t = describeFps({ 'container-fps': 24, 'estimated-vf-fps': 60, 'frame-drop-count': 0 }, 'CPU 光流');
    expect(t).toContain('原片 24.0 fps');
    expect(t).toContain('补帧 60.0 fps');
    expect(t).toContain('+36.0 帧');
    expect(t).toContain('CPU 光流');
    expect(t).toContain('丢帧 0');
  });

  it('关补帧时文案如实说"未补帧"且 +0 帧', () => {
    const t = describeFps({ 'container-fps': 24, 'estimated-vf-fps': 24 }, null);
    expect(t).toContain('未补帧');
    expect(t).toContain('+0 帧');
  });

  it('**绝不拿显示器刷新率充数**（旧 bug：165Hz 屏永远显示 165 fps）', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 24, 'display-fps': 165 },
      null,
    );
    expect(t).not.toContain('165');
    expect(t).toContain('+0 帧');
  });

  it('没有输出帧率时不编造增量', () => {
    const t = describeFps({ 'container-fps': 23.976 }, null);
    expect(t).toContain('原片 24.0 fps');
    expect(t).not.toContain('+3');
    expect(t).not.toContain('NaN');
  });

  it('全缺失时返回空串（界面显示占位文案而不是 "NaN"）', () => {
    expect(describeFps({}, null)).toBe('');
  });
});

/* ============================================================
   ③ 画质档：合并 v2/play 转码档
   ============================================================ */

describe('画质档：file/download 成功也要补拉 v2/play 转码档', () => {
  const svc = read('src/main/quark/service.ts');

  it('file/download 成功分支里发起了异步补拉（不 await）', () => {
    const at = svc.indexOf('void this.supplementTranscode(fid)');
    expect(at).toBeGreaterThan(-1);
    const before = svc.slice(Math.max(0, at - 1400), at);
    /** 必须在 `dl.ok` 分支内 */
    expect(before).toContain('if (dl.ok)');
    /** 绝不能 await（会让原画起播白等一次 v2/play） */
    expect(svc.slice(at - 20, at)).not.toContain('await');
  });

  it('补拉结果按 fid 核对后才合并（防串片）', () => {
    const at = svc.indexOf('private async supplementTranscode(');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 1800);
    expect(body).toContain('cur.cloudFid !== fid');
    expect(body).toContain('buildQualities(');
    expect(body).toContain('onTranscodeReady');
  });

  it('同一 fid 的补拉去重（不重复打 v2/play）', () => {
    expect(svc).toContain('transcodeInflight.has(key)');
    expect(svc).toContain("const key = 'transcode:' + fid");
  });

  it('setQuality 能从 fid 缓存里取到后到的档位地址', () => {
    const at = svc.indexOf('setQuality(id: string)');
    const body = svc.slice(at, at + 1200);
    expect(body).toContain('this.transcodeUrlsByFidMap.get(c.cloudFid)');
  });

  it('没有转码档时给明确中文原因（不静默）', () => {
    const at = svc.indexOf('setQuality(id: string)');
    const body = svc.slice(at, at + 1600);
    expect(body).toContain('这一档画质没有可用地址');
  });
});

describe('画质 UI：底栏显示档位名 + 切流畅档真执行', () => {
  const ps = codeOnly(read('src/renderer/app/PlayerStage.tsx'));

  it('画质按钮显示当前档位名，不再写死「画质」', () => {
    expect(ps).toContain('data-role="quality-btn"');
    expect(ps).toContain('{curQualityLabel}');
    expect(ps).toContain("'·单档'");
  });

  it('「切流畅档」既不在底栏也不在画质菜单（v3.6.1：推荐项已删）', () => {
    /**
     * v3.3.0 底栏独立大蓝框 → v3.6.0 收进画质菜单置顶 → v3.6.1 用户真机
     * 手测指出"下面已经把档位列全了，多出来的『推荐』重复又抢注意力"，
     * 要求彻底删掉。所以两处都断言**不存在**。
     */
    expect(ps).not.toContain('data-role="quality-suggest"');
    const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(hud).not.toContain('data-role="quality-suggest"');
    /** 真实档位仍可点：档位按钮依然直连 setQuality */
    expect(hud).toContain('window.hud.setQuality(');
  });

  it('画质菜单里没有「推荐」字样（v3.6.1 去置顶项）', () => {
    const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(hud).not.toContain('推荐');
    expect(hud).not.toContain('__smooth');
    expect(hud).not.toContain("切到 ${pick.label} 流畅档");
  });

  it('无转码档时画质菜单仍明确说明「只有原画」', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('这条线路只有一档清晰度');
    /** 只有 1 档时底栏按钮带「·单档」标记（不留悬念） */
    expect(ps).toContain("'·单档'");
  });

  it('切换有明确 Toast（正在切换 → 已切换并续播）', () => {
    expect(ps).toContain('正在切换至 ${label}…');
    expect(ps).toContain('已切换至 ${label}');
  });

  it('优先 1080P，其次 720P', () => {
    const at = ps.indexOf('const smoothTarget');
    const body = ps.slice(at, at + 600);
    expect(body).toContain('/1080|超清/');
    expect(body).toContain('/720|高清/');
  });

  it('监听 evt:quarkQuality 事件（到货立刻刷新菜单）', () => {
    expect(ps).toContain("'evt:quarkQuality'");
  });
});

/* ============================================================
   ④ 单击暂停 0ms + 双击还原 + 全屏 HUD
   ============================================================ */

describe('单击画面暂停：0ms + 双击还原', () => {
  const c = read('src/shared/constants.ts');
  const stage = read('src/main/stage/stage-coordinator.ts');

  it('单击延迟常量降到 0（彻底去掉 210ms）', () => {
    expect(c).toMatch(/CLICK_DELAY_MS = 0/);
  });

  it('actClick 立刻 togglePause（不再 setTimeout）', () => {
    const at = stage.indexOf('actClick(at?: number): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 3400);
    expect(body).toContain('this.queuePause(');
    expect(body).toContain('this.mpv.togglePause()');
    expect(body).not.toContain('setTimeout');
  });

  it('actClick 在串行链里记录真实翻转（供双击还原）', () => {
    const at = stage.indexOf('actClick(at?: number): void {');
    const body = stage.slice(at, at + 3200);
    expect(body).toContain('this.gestureFlips += 1');
    expect(body).toContain('this.lastTogglePaused = r');
    expect(body).toContain('DOUBLE_CLICK_WINDOW_MS');
  });

  it('actDoubleClick 把单击的暂停翻回去再切全屏', () => {
    const at = stage.indexOf('actDoubleClick(at?: number): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 4200);
    expect(body).toContain('this.gestureFlips');
    /** v4.2.5：直接落回点击前状态（串行化写入，不和并发 toggle 抢） */
    expect(body).toContain('this.mpv.togglePause()');
    expect(body).toContain('this.actToggleFullscreen()');
  });

  it('**按真实翻转奇偶恢复**（不依赖 paused 缓存）', () => {
    /**
     * v4.2.5 定稿：`gestureFlips` 在串行 pause 链里由**真实 toggle 结果**累加。
     *  · 偶数翻（正常双击两下都到）→ 状态已回到点击前，不补翻；
     *  · 奇数翻（合成器合并成一下）→ 补翻一次。
     */
    const at = stage.indexOf('actDoubleClick(at?: number): void {');
    const body = stage.slice(at, at + 4200);
    expect(body).toContain('const needFlip = flips > 0 && (flips % 2) === 1');
    expect(body).toContain('this.gestureFlips');
    expect(body).not.toContain('this.clickHistory');
    /** 不该再有 `await this.mpv.setPaused(before)` 这种依赖快照的恢复调用（注释里提到不算） */
    expect(body).not.toMatch(/await this\.mpv\.setPaused\(before\)/);    /** actClick 必须在串行链里累加真实翻转次数 */
    const clickAt = stage.indexOf('actClick(at?: number): void {');
    const clickBody = stage.slice(clickAt, clickAt + 3600);
    expect(clickBody).toContain('this.gestureFlips += 1');
    expect(clickBody).toContain('this.lastTogglePaused = r');
    expect(clickBody).toContain('this.lastClickAt = nowClick');
  });

  it('双击后仍然吞掉尾随单击（不误暂停）', () => {
    const at = stage.indexOf('actDoubleClick(at?: number): void {');
    const body = stage.slice(at, at + 4200);
    expect(body).toContain('this.swallowClicksUntil = Math.max(Date.now(), nowDbl) + CLICK_SWALLOW_MS');
  });

  it('全屏 HUD 透明层接单击（stage:click → actClick）', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('data-role="hud-hit-layer"');
    expect(hud).toContain('hitClicks.onClick');
    expect(hud).toContain('useHitLayerClicks');
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toContain("handle('stage:click'");
    expect(ipc).toContain('stage.actClick(');
  });

  it('HUD preload 暴露 sbxClick（走 stage:click）', () => {
    const pre = read('src/preload/hud-preload.ts');
    expect(pre).toContain('sbxClick');
    expect(pre).toContain("'stage:click'");
  });

  it('中央瞬态图标存在且不拦点击（pointerEvents none）', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('data-role="hud-pause-flash"');
    expect(hud).toContain('pointerEvents: \'none\'');
    const ps = read('src/renderer/app/PlayerStage.tsx');
    expect(ps).toContain('data-role="stage-pause-flash"');
  });

  it('底栏播放/暂停按钮热区 ≥ 38×34（v3.6.0 大号圆角主按钮）', () => {
    const ps = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
    const at = ps.indexOf('data-role="play-pause-btn"');
    expect(at).toBeGreaterThan(-1);
    const block = ps.slice(at, at + 320);
    expect(block).toContain('width: 38');
    expect(block).toContain('minHeight: 34');
  });
});

/* ============================================================
   ⑤ IPC 接线完整性
   ============================================================ */

describe('IPC：fx 通道全链路', () => {
  const contract = read('src/shared/ipc-contract.ts');
  const ipc = read('src/main/ipc.ts');
  const pre = read('src/preload/index.ts');
  const hudPre = read('src/preload/hud-preload.ts');

  it('契约表里有 fx:get / fx:set / fx:reset / fx:fps', () => {
    for (const ch of ["'fx:get'", "'fx:set'", "'fx:reset'", "'fx:fps'"]) {
      expect(contract).toContain(ch);
    }
  });

  it('主进程注册了全部 fx handler', () => {
    for (const ch of ["handle('fx:get'", "handle('fx:set'", "handle('fx:reset'", "handle('fx:fps'"]) {
      expect(ipc).toContain(ch);
    }
  });

  it('主窗口与 HUD 的 preload 白名单都放行 fx 通道', () => {
    for (const ch of ["'fx:get'", "'fx:set'", "'fx:reset'", "'fx:fps'"]) {
      expect(pre).toContain(ch);
      expect(hudPre).toContain(ch);
    }
  });

  it('起播后自动应用已保存的补帧目标刷新率（v3.5.1 起不再全量重发）', () => {
    const at = ipc.indexOf('async loadMpv(');
    const body = ipc.slice(at, at + 1400);
    /**
     * 起播走 `startupProps` 带参数，运行期改配置走 `applyFxDiff`。
     * 起播路径异步触发 `syncForCurrentMedia()`（其内部再调 `applySmoothMotionTarget()`，避免阻塞首帧）。
     */
    expect(body).toContain('syncForCurrentMedia()');
    expect(body).not.toContain('applyFx(settings)');
    expect(ipc).toContain('await this.applySmoothMotionTarget()');
  });

  it('每项属性写入失败都如实记录（不让整批回滚）', () => {
    /** v3.5.1 起统一走 applyFxDiff（只下发变更项），失败仍逐条记录 */
    const at = ipc.indexOf('private async applyFxDiff(');
    /** v3.8.1：又多了尺寸等待/复用 + 降级撤 vf，窗口放宽到 10000 */
    const body = ipc.slice(at, at + 10000);
    expect(body).toContain('r.failed.length');
    expect(body).toContain("rlog('fx'");
  });

  it('增强面板画在 HUD 上（mpv 会盖住主窗口 HTML）', () => {
    expect(contract).toContain("'enhance'");
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain("isHud ? 'hud-enhance-panel' : 'enhance-panel'");
    expect(hud).toContain('data-role="fx-reset"');
    const ps = read('src/renderer/app/PlayerStage.tsx');
    expect(ps).toContain('data-role="enhance-btn"');
  });
});
