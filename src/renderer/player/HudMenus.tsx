/**
 * **HUD 倍速 / 画质 / 音轨菜单渲染**（Phase 4 从 Hud.tsx 独立抽离）。
 */
import type { JSX } from 'react';
import type { HudSnapshot } from '../../shared/ipc-contract';
import type { MediaTrack, PlaybackState } from '../../shared/types';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function trackLabel(t: MediaTrack): string {
  if (t.height > 0) return `${t.height}P${t.bitrate ? ` · ${(t.bitrate / 1e6).toFixed(1)}M` : ''}`;
  if (t.width > 0 && t.height > 0) return `${t.width}x${t.height}`;
  return t.title || t.codec || `轨 ${t.id}`;
}

export function HudSpeedMenu(props: {
  readonly state: PlaybackState | null;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <>
      {SPEEDS.map((s) => (
        <button
          key={s}
          className="hud-menu__item"
          data-checked={Math.abs((props.state?.speed ?? 1) - s) < 0.01}
          onClick={() => { void window.hud.setSpeed(s); props.onClose(); }}
        >
          <span>{s === 1 ? '正常' : `${s}×`}</span>
          {Math.abs((props.state?.speed ?? 1) - s) < 0.01 ? <span>✓</span> : null}
        </button>
      ))}
    </>
  );
}

export function HudQualityMenu(props: {
  readonly snap: HudSnapshot | null;
  readonly videoTracks: readonly MediaTrack[];
  readonly qualityError: string;
  readonly quarkNote: string;
  readonly onQualityError: (msg: string) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const quarkQualityList = props.snap?.quark?.qualities ?? [];
  if (quarkQualityList.length) {
    const selected = props.snap?.quark?.selectedQuality ?? 'original';
    return (
      <>
        {quarkQualityList.map((q) => (
          <button
            key={q.id}
            className="hud-menu__item"
            data-checked={q.id === selected}
            onClick={() => {
              props.onClose();
              if (q.id === selected) return;
              window.dispatchEvent(new CustomEvent('sbx-hud-party-toast', { detail: `正在切换至 ${q.label}…` }));
              void window.hud.setQuality(q.id).then((r) => {
                if (r && r.ok === false) {
                  const errMsg = r.error?.message ?? '这一档暂时切不了';
                  props.onQualityError(errMsg);
                  window.dispatchEvent(new CustomEvent('sbx-hud-party-toast', { detail: `⚠ ${errMsg}` }));
                } else {
                  props.onQualityError('');
                  window.dispatchEvent(new CustomEvent('sbx-hud-party-toast', { detail: `已切换至 ${q.label}` }));
                }
              }).catch((err: unknown) => {
                const errMsg = err instanceof Error ? err.message : '切换画质失败';
                props.onQualityError(errMsg);
                window.dispatchEvent(new CustomEvent('sbx-hud-party-toast', { detail: `⚠ ${errMsg}` }));
              });
            }}
          >
            <span>{q.label}</span>
            {q.id === selected ? <span>✓</span> : null}
          </button>
        ))}
        <div key="__cache" className="hud-menu__note">
          {props.qualityError ? `⚠ ${props.qualityError}` : props.quarkNote}
        </div>
      </>
    );
  }
  if (props.videoTracks.length) {
    return (
      <>
        {props.videoTracks.map((t) => (
          <button
            key={t.id}
            className="hud-menu__item"
            data-checked={t.selected}
            onClick={() => { void window.hud.setTrack('video', t.id); props.onClose(); }}
          >
            <span>{trackLabel(t)}</span>
            {t.selected ? <span>✓</span> : null}
          </button>
        ))}
      </>
    );
  }
  return <button className="hud-menu__item" disabled>这条线路只有一档清晰度</button>;
}

export function HudAudioMenu(props: {
  readonly audioTracks: readonly MediaTrack[];
  readonly onClose: () => void;
}): JSX.Element {
  if (!props.audioTracks.length) {
    return <button className="hud-menu__item" disabled>没有可选音轨</button>;
  }
  return (
    <>
      {props.audioTracks.map((t) => (
        <button
          key={t.id}
          className="hud-menu__item"
          data-checked={t.selected}
          onClick={() => { void window.hud.setTrack('audio', t.id); props.onClose(); }}
        >
          <span>{t.title || t.lang || `音轨 ${t.id}`}</span>
          {t.selected ? <span>✓</span> : null}
        </button>
      ))}
    </>
  );
}
