/**
 * v4.6.7 模块 4：**同步漂移锁 0.5s + 一键加入提速**（PC 侧）。
 *
 * 这一组大多是静态断言（读源码），因为它们是"参数与阈值有没有真的改到"的问题：
 * 用真机跑同步要两台设备 + 一个中继，成本太高；而阈值写错一次
 * 就是"每 10 秒跳一下"或者"永远追不上"。
 */
import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';

const read = (p: string): string => readSourceCluster(p);

describe('① 播放器侧四级纠偏阶梯', () => {
  const pc = read('src/main/playback/playback-controller.ts');
  const dc = read('src/main/watch-party/drift-controller.ts');

  it('四条阈值都在', () => {
    expect(dc).toContain('DEADZONE_MS = 220');
    expect(dc).toContain('GENTLE_DRIFT_MS = 500');
    expect(dc).toContain('HARD_SEEK_DRIFT_MS = 1_250');
    expect(dc).toContain('HARD_SEEK_COOLDOWN_MS = 3_500');
  });

  it('死区内不动速率（避免持续微抖）', () => {
    expect(dc).toContain('driftMs >= DriftController.DEADZONE_MS');
    expect(dc).toContain("kind: 'restore_speed'");
    expect(pc).toContain("else if (decision.kind === 'restore_speed')");
    expect(pc).toContain('this.clearWpRateNudge(true)');
  });

  it('220–500ms ±4%，500–1250ms ±6–11% 平滑追平（不触发 HLS 硬跳抽搐）', () => {
    expect(dc).toContain('1.04 : 0.96');
    expect(dc).toContain('0.06 + 0.05 * t');
  });

  it('≥1250ms 硬跳 + 动态实测时延补偿 + 3.5s 冷却（不再固定 0.20×speed）', () => {
    expect(dc).toContain('driftMs >= DriftController.HARD_SEEK_DRIFT_MS');
    expect(dc).toContain('this.computeSeekLeadSec(baseSpeed)');
    expect(dc).toContain('this.hardSeekCooldownUntilMs = nowMs + DriftController.HARD_SEEK_COOLDOWN_MS');
    /* 旧的双重提前量必须消失 */
    expect(dc).not.toContain('0.20 * baseSpeed');
  });

  it('硬跳补偿支持实测 seek 耗时自适应并兜底心跳间隔', () => {
    expect(pc).toContain('private mpvSeekLeadSec(baseSpeed: number): number');
    expect(dc).toContain('this.measuredSeekLatencyMs');
    expect(dc).toContain('0.18 + 0.14 * t');
    expect(dc).toContain('this.heartbeatGapMs');
  });

  it('冷却期内不硬跳（防止连续 seek 抖动）', () => {
    expect(dc).toContain('input.nowMs < this.hardSeekCooldownUntilMs');
  });

  it('速率微调抽成单一助手（去掉三处重复）', () => {
    expect(pc).toContain('private nudgeWpRate(baseSpeed: number, factor: number): void');
    expect(pc).toContain('this.nudgeWpRate(baseSpeed,');
  });
});

describe('② 服务端时间轴与锚点', () => {
  const svc = read('src/main/watch-party/service.ts');

  it('漂移阈值与播放器阶梯对齐（220ms 死区）', () => {
    expect(svc).toContain('if (driftMs < 220) return;');
  });

  it('只有硬跳才占长抑制窗', () => {
    expect(svc).toContain('this.markDriftCorrection(driftMs >= 1_250 ? 700 : 400)');
  });

  it('anchor 位置按滤波 halfRtt（上限 600ms）外推（不把 RTT 误差与尖峰算进偏差）', () => {
    expect(svc).toContain('const halfRttSec = Math.min(600, this.effectiveRttMs()) / 1000 / 2;');
    expect(svc).toContain('const pushAhead = pos.paused ? 0 : halfRttSec * this.clampSpeed(pos.speed);');
  });

  it('pause/play/seek 的播放状态写入统一用本地单调时钟', () => {
    /* 全文件不应出现裸 Date.now() 当作播放时间轴 */
    expect(svc).toContain('function localNowMs(): number');
    expect(svc).toContain('serverTime: Math.round(now + this.clockOffsetMs)');
  });

  it('WS 建连即做 5 次快速 NTP 采样', () => {
    const burst = svc.match(/for \(const delay of \[250, 500, 800, 1100\]\)/g) ?? [];
    expect(burst.length).toBeGreaterThanOrEqual(2);
  });

  it('时钟采样采用滑动窗口最低 RTT Top-3 中位数滤波', () => {
    expect(svc).toContain('this.clockWindow.push({ rtt, offset });');
    expect(svc).toContain('this.clockWindow.length > 8');
    expect(svc).toContain('this.bestRttMs = lowest[0]!.rtt;');
  });
});

describe('③ ws-client 代理解析与回落', () => {
  const ws = read('src/main/watch-party/ws-client.ts');

  it('代理解析结果带 TTL 缓存（避免每次重连都走 PAC）', () => {
    expect(ws).toContain('PROXY_CACHE_TTL_MS = 60_000');
    expect(ws).toContain('proxyCache');
    expect(ws).toContain('const hit = proxyCache.get(cacheKey);');
  });

  it('PAC 解析有 500ms 超时（PAC 卡住不拖死重连）', () => {
    expect(ws).toContain("setTimeout(() => resolve(''), 500)");
    expect(ws).toContain('Promise.race');
  });

  it('代理隧道 3s 未建立就回落直连', () => {
    expect(ws).toContain('const tunnelTimer = setTimeout(() => { fallbackDirect(); }, 3_000);');
    expect(ws).toMatch(/proxyReq\.on\('error', \(\) => \{\s*clearTimeout\(tunnelTimer\)/);
  });
});

describe('④ 夸克起播提速', () => {
  const svc = read('src/main/quark/service.ts');

  it('大文件也先试 file/download；只有真实撞过 23018 才跳过（v4.6.9 修正体积预判）', () => {
    expect(svc).toContain('private downloadSizeLimitHit = false');
    expect(svc).not.toContain('QUARK_DOWNLOAD_LIMIT_HINT_BYTES');
    expect(svc).not.toContain('knownSizeBytes');
    const at = svc.indexOf('private async resolveStreamFor');
    const body = svc.slice(at, at + 2600);
    expect(body).toMatch(/if \(this\.downloadSizeLimitHit\) \{[\s\S]{0,300}getPlayUrl/);
    expect(body).toMatch(/const dl = await this\.api\.getDownloadUrl\(fid\)/);
  });

  it('起播把真实体积传进 resolveStreamFor', () => {
    /* ShareEpisode 的字段是 sizeBytes（旧断言写成 ep.size，实际根本编译不过） */
    expect(svc).toMatch(/resolveStreamFor\(cloudFid, ep\.sizeBytes \?\? 0\)/);
  });

  it('缓存目录 fid 复用（不每次起播都现查）', () => {
    expect(svc).toContain('private async ensureCacheDirCached()');
    expect(svc).toContain('if (this.cacheDirFid) return ok(this.cacheDirFid);');
  });
});
