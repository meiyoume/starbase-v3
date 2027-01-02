/**
 * v5.1.0：播放偏好与按剧记忆的片头/片尾跳过纯逻辑模块（可单测，不依赖 Electron）。
 */
import type { AudioPresetMode, VideoAspectMode } from '../../shared/ipc-contract';

export interface SeriesSkipConfig {
  /** 片头跳过秒数（0 = 关闭） */
  readonly introSec: number;
  /** 片尾提前切集秒数（0 = 关闭） */
  readonly outroSec: number;
  /** 播放结束或到达片尾时自动连播下一集 */
  readonly autoNext: boolean;
}

export interface PlayerPrefs {
  readonly aspect: VideoAspectMode;
  readonly audioPreset: AudioPresetMode;
}

export const DEFAULT_SERIES_SKIP: SeriesSkipConfig = {
  introSec: 0,
  outroSec: 0,
  autoNext: true,
};

export const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  aspect: 'auto',
  audioPreset: 'standard',
};

const SERIES_SKIP_KEY = 'starbase.seriesSkip.v1';
const PLAYER_PREFS_KEY = 'starbase.playerPrefs.v1';
const MAX_SERIES_ENTRIES = 80;

export function seriesSkipKey(title: string, shareId?: string): string {
  const sid = String(shareId || '').trim();
  if (sid) return `share:${sid}`;
  const clean = String(title || '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[\s._-]+(?:第?\d{1,4}[集话期]?|S\d{1,2}E\d{1,3}|EP?\d{1,4})$/i, '')
    .trim()
    .toLowerCase();
  return clean ? `title:${clean.slice(0, 64)}` : 'default';
}

function clampSkipSec(n: unknown): number {
  const v = Math.round(Number(n) || 0);
  return Math.max(0, Math.min(600, v));
}

function readAllSeriesSkip(): Record<string, SeriesSkipConfig> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(SERIES_SKIP_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<SeriesSkipConfig>>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, SeriesSkipConfig> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== 'object') continue;
      out[k] = {
        introSec: clampSkipSec(v.introSec),
        outroSec: clampSkipSec(v.outroSec),
        autoNext: v.autoNext !== false,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function readSeriesSkip(key: string): SeriesSkipConfig {
  const all = readAllSeriesSkip();
  return all[key] ?? DEFAULT_SERIES_SKIP;
}

export function saveSeriesSkip(key: string, patch: Partial<SeriesSkipConfig>): SeriesSkipConfig {
  const all = readAllSeriesSkip();
  const prev = all[key] ?? DEFAULT_SERIES_SKIP;
  const next: SeriesSkipConfig = {
    introSec: patch.introSec !== undefined ? clampSkipSec(patch.introSec) : prev.introSec,
    outroSec: patch.outroSec !== undefined ? clampSkipSec(patch.outroSec) : prev.outroSec,
    autoNext: patch.autoNext !== undefined ? !!patch.autoNext : prev.autoNext,
  };
  all[key] = next;
  const keys = Object.keys(all);
  if (keys.length > MAX_SERIES_ENTRIES) {
    for (const k of keys.slice(0, keys.length - MAX_SERIES_ENTRIES)) {
      if (k !== key) delete all[k];
    }
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SERIES_SKIP_KEY, JSON.stringify(all));
    }
  } catch { /* 隐私模式忽略 */ }
  return next;
}

export function readPlayerPrefs(): PlayerPrefs {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_PLAYER_PREFS;
    const raw = window.localStorage.getItem(PLAYER_PREFS_KEY);
    if (!raw) return DEFAULT_PLAYER_PREFS;
    const j = JSON.parse(raw) as Partial<PlayerPrefs>;
    const aspect: VideoAspectMode = (j.aspect === '16:9' || j.aspect === '4:3' || j.aspect === 'fill' || j.aspect === 'stretch')
      ? j.aspect
      : 'auto';
    const audioPreset: AudioPresetMode = (j.audioPreset === 'vocal' || j.audioPreset === 'cinema')
      ? j.audioPreset
      : 'standard';
    return { aspect, audioPreset };
  } catch {
    return DEFAULT_PLAYER_PREFS;
  }
}

export function savePlayerPrefs(patch: Partial<PlayerPrefs>): PlayerPrefs {
  const prev = readPlayerPrefs();
  const next: PlayerPrefs = {
    aspect: patch.aspect ?? prev.aspect,
    audioPreset: patch.audioPreset ?? prev.audioPreset,
  };
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify(next));
    }
  } catch { /* */ }
  return next;
}

export type AutoSkipDecision = 'none' | 'skip-intro' | 'next-episode';

/**
 * 纯函数决策：判断当前帧是否应触发跳过片头或跳过片尾连播。
 * 一起看连接期间强制返回 `'none'`，绝不干扰双端同步时间轴。
 */
export function decideAutoSkip(input: {
  readonly posSec: number;
  readonly durSec: number;
  readonly introSec: number;
  readonly outroSec: number;
  readonly autoNext: boolean;
  readonly hasNextEpisode: boolean;
  readonly watchPartyConnected: boolean;
  readonly introHandled: boolean;
  readonly outroHandled: boolean;
}): AutoSkipDecision {
  if (input.watchPartyConnected) return 'none';
  const pos = Number(input.posSec);
  const dur = Number(input.durSec);
  if (!Number.isFinite(pos) || pos < 0) return 'none';
  if (
    !input.introHandled
    && input.introSec > 0
    && pos >= 0.4
    && pos < input.introSec - 1.5
    && (dur <= 0 || dur > input.introSec + 15)
  ) {
    return 'skip-intro';
  }
  if (
    !input.outroHandled
    && input.autoNext
    && input.hasNextEpisode
    && input.outroSec > 0
    && Number.isFinite(dur)
    && dur > input.introSec + input.outroSec + 20
    && pos >= dur - input.outroSec
  ) {
    return 'next-episode';
  }
  return 'none';
}
