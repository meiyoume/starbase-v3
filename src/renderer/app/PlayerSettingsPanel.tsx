import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import type { AudioPresetMode, VideoAspectMode } from '../../shared/ipc-contract';
import { bridge } from './bridge';
import { playbackActions } from '../store/playback-store';
import type { SeriesSkipConfig } from './player-prefs';

export interface PlayerSettingsPanelProps {
  readonly aspect: VideoAspectMode;
  readonly audioPreset: AudioPresetMode;
  readonly skipConfig: SeriesSkipConfig;
  readonly positionSec: number;
  readonly durationSec: number;
  readonly watchPartyConnected: boolean;
  readonly onChangeAspect: (mode: VideoAspectMode) => void;
  readonly onChangeAudioPreset: (preset: AudioPresetMode) => void;
  readonly onChangeSkip: (patch: Partial<SeriesSkipConfig>) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  readonly onClose: () => void;
}

const ASPECT_OPTS: readonly { id: VideoAspectMode; label: string }[] = [
  { id: 'auto', label: '默认' },
  { id: '16:9', label: '16:9' },
  { id: '4:3', label: '4:3' },
  { id: 'fill', label: '铺满' },
  { id: 'stretch', label: '拉伸' },
];

const AUDIO_OPTS: readonly { id: AudioPresetMode; label: string; desc: string }[] = [
  { id: 'standard', label: '标准音效', desc: '原始均衡输出' },
  { id: 'vocal', label: '人声清晰', desc: '增强对白与响度' },
  { id: 'cinema', label: '影院低音', desc: '增强低频与临场感' },
];

const SKIP_PRESETS = [0, 60, 90, 120, 150];

function fmtSec(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s <= 0) return '关';
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}分${r > 0 ? `${r}秒` : ''}` : `${s}秒`;
}

export function PlayerSettingsPanel(props: PlayerSettingsPanelProps): JSX.Element {
  const [preferOriginal, setPreferOriginal] = useState(false);
  const [savingPref, setSavingPref] = useState(false);
  /** v5.2.0：实时拉取最新播放位置（1Hz），修复 PlayerStage 离散过滤导致「设为当前/设为距尾」按钮停在 0s 不出现 */
  const [livePosSec, setLivePosSec] = useState<number>(() => Math.max(props.positionSec, playbackActions.getLatestPositionSec()));

  useEffect(() => {
    setLivePosSec(Math.max(0, playbackActions.getLatestPositionSec() || props.positionSec));
    const t = window.setInterval(() => {
      const latest = playbackActions.getLatestPositionSec();
      if (Number.isFinite(latest) && latest >= 0) setLivePosSec(latest);
    }, 1000);
    return () => window.clearInterval(t);
  }, [props.positionSec]);

  useEffect(() => {
    let alive = true;
    void bridge().invoke('quark:cacheConfig')
      .then((c) => { if (alive) setPreferOriginal(c.preferOriginal === true); })
      .catch(() => { /* */ });
    return () => { alive = false; };
  }, []);

  const togglePreferOriginal = async (next: boolean): Promise<void> => {
    if (savingPref || next === preferOriginal) return;
    setSavingPref(true);
    try {
      const updated = await bridge().invoke('quark:setCacheConfig', { preferOriginal: next });
      setPreferOriginal(updated.preferOriginal === true);
      props.onToast(next
        ? '默认画质已设为「原画（会员直链）」（下一集生效，当前可随时从底栏画质切换）'
        : '默认画质已设为「官方 4K 流畅流」（低网速秒开，随时可切原画）');
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setSavingPref(false);
    }
  };

  const currentPos = livePosSec > 0 ? livePosSec : props.positionSec;
  const remToEnd = props.durationSec > 0
    ? Math.max(0, Math.round(props.durationSec - currentPos))
    : 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="cinema-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-3.5 py-3.5 text-[12px]">
        {/* 默认画质流策略 */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[#eef2f8]">夸克默认画质偏好</span>
            <span className="text-[10.5px] text-[#8f9bb0]">播放中仍可随时切换</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-role="fx-opt"
              data-on={!preferOriginal}
              disabled={savingPref}
              className="flex flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left"
              onClick={() => void togglePreferOriginal(false)}
            >
              <span className="text-[12px] font-semibold">官方 4K 流畅流</span>
              <span className="text-[10px] opacity-80">推荐 · 低网速秒开</span>
            </button>
            <button
              type="button"
              data-role="fx-opt"
              data-on={preferOriginal}
              disabled={savingPref}
              className="flex flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left"
              onClick={() => void togglePreferOriginal(true)}
            >
              <span className="text-[12px] font-semibold">原画（会员直链）</span>
              <span className="text-[10px] opacity-80">无损原盘 · 4路缓存</span>
            </button>
          </div>
        </section>

        {/* 画面比例 */}
        <section className="flex flex-col gap-2">
          <span className="font-semibold text-[#eef2f8]">画面比例</span>
          <div className="grid grid-cols-5 gap-1">
            {ASPECT_OPTS.map((o) => (
              <button
                key={o.id}
                type="button"
                data-role="fx-opt"
                data-on={props.aspect === o.id}
                className="h-8 text-[11.5px]"
                onClick={() => props.onChangeAspect(o.id)}
              >
                {o.label}
              </button>
            ))}
          </div>
        </section>

        {/* 音效模式 */}
        <section className="flex flex-col gap-2">
          <span className="font-semibold text-[#eef2f8]">音效模式</span>
          <div className="grid grid-cols-3 gap-1.5">
            {AUDIO_OPTS.map((o) => (
              <button
                key={o.id}
                type="button"
                data-role="fx-opt"
                data-on={props.audioPreset === o.id}
                className="flex flex-col items-center gap-0.5 rounded-lg px-2 py-2"
                title={o.desc}
                onClick={() => props.onChangeAudioPreset(o.id)}
              >
                <span className="text-[11.5px] font-medium">{o.label}</span>
              </button>
            ))}
          </div>
        </section>

        {/* 跳过片头/片尾（按剧记忆） */}
        <section className="flex flex-col gap-2.5 rounded-xl p-3"
          style={{ background: 'rgba(255,255,255,.04)', border: '1px solid rgba(255,255,255,.07)' }}>
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[#eef2f8]">跳过片头 / 片尾</span>
            <span className="text-[10.5px] text-[#7fb2ff]">按剧集自动记忆</span>
          </div>

          {props.watchPartyConnected ? (
            <div className="rounded-lg px-2.5 py-1.5 text-[11px]"
              style={{ background: 'rgba(59,130,246,.14)', color: '#93c5fd' }}>
              一起看已连接：自动暂停片头/片尾跳过，确保双端进度严格对齐
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] text-[#9aa4b5]">
              <span>跳过片头：<b className="text-[#eef2f8]">{fmtSec(props.skipConfig.introSec)}</b></span>
              {currentPos > 5 && currentPos <= 600 ? (
                <button
                  type="button"
                  className="px-2 py-0.5 text-[10.5px]"
                  style={{ background: 'rgba(91,156,255,.16)', color: '#93c5fd' }}
                  onClick={() => {
                    const sec = Math.round(currentPos);
                    props.onChangeSkip({ introSec: sec });
                    props.onToast(`已将本剧片头设为 ${fmtSec(sec)}`);
                  }}
                >
                  设为当前 ({fmtSec(currentPos)})
                </button>
              ) : null}
            </div>
            <div className="grid grid-cols-5 gap-1">
              {SKIP_PRESETS.map((s) => (
                <button
                  key={`in-${s}`}
                  type="button"
                  data-role="fx-opt"
                  data-on={props.skipConfig.introSec === s}
                  className="h-7 text-[11px]"
                  onClick={() => props.onChangeSkip({ introSec: s })}
                >
                  {s === 0 ? '关' : `${s}s`}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] text-[#9aa4b5]">
              <span>跳过片尾：<b className="text-[#eef2f8]">{fmtSec(props.skipConfig.outroSec)}</b></span>
              {remToEnd > 5 && remToEnd <= 600 ? (
                <button
                  type="button"
                  className="px-2 py-0.5 text-[10.5px]"
                  style={{ background: 'rgba(91,156,255,.16)', color: '#93c5fd' }}
                  onClick={() => {
                    props.onChangeSkip({ outroSec: remToEnd });
                    props.onToast(`已将本剧片尾提前切集设为 ${fmtSec(remToEnd)}`);
                  }}
                >
                  设为距尾 ({fmtSec(remToEnd)})
                </button>
              ) : null}
            </div>
            <div className="grid grid-cols-5 gap-1">
              {SKIP_PRESETS.map((s) => (
                <button
                  key={`out-${s}`}
                  type="button"
                  data-role="fx-opt"
                  data-on={props.skipConfig.outroSec === s}
                  className="h-7 text-[11px]"
                  onClick={() => props.onChangeSkip({ outroSec: s })}
                >
                  {s === 0 ? '关' : `${s}s`}
                </button>
              ))}
            </div>
          </div>

          <label className="flex cursor-pointer items-center justify-between pt-1 text-[11.5px] text-[#cfd8e6]">
            <span>到达片尾自动连播下一集</span>
            <input
              type="checkbox"
              checked={props.skipConfig.autoNext}
              onChange={(e) => props.onChangeSkip({ autoNext: e.currentTarget.checked })}
              className="h-4 w-4 accent-[#3b6cf6]"
            />
          </label>
        </section>

        {/* 快捷键速查 */}
        <section className="flex flex-col gap-1.5 rounded-xl p-3 text-[11px] text-[#9aa4b5]"
          style={{ background: 'rgba(255,255,255,.03)', border: '1px solid rgba(255,255,255,.06)' }}>
          <div className="font-semibold text-[#dbe2ec]">快捷键</div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1">
            <span>空格 · 播放 / 暂停</span>
            <span>F / 双击 · 全屏</span>
            <span>← / → · 快退 / 快进 10s</span>
            <span>↑ / ↓ · 音量增减</span>
            <span>S · 截屏并复制</span>
            <span>M · 静音切换</span>
          </div>
        </section>
      </div>
    </div>
  );
}
