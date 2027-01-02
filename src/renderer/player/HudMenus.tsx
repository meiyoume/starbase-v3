/**
 * **HUD 倍速 / 画质 / 音轨菜单渲染**（Phase 4 从 Hud.tsx 独立抽离；v5.1.6 加固非激活透明窗点击触发）。
 */
import { useRef, type JSX, type MouseEvent, type PointerEvent } from 'react';
import type { HudSnapshot } from '../../shared/ipc-contract';
import type { MediaTrack, PlaybackState } from '../../shared/types';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function trackLabel(t: MediaTrack): string {
  if (t.height > 0) return `${t.height}P${t.bitrate ? ` · ${(t.bitrate / 1e6).toFixed(1)}M` : ''}`;
  if (t.width > 0 && t.height > 0) return `${t.width}x${t.height}`;
  return t.title || t.codec || `轨 ${t.id}`;
}

/**
 * v5.1.6：HUD 是 `WS_EX_NOACTIVATE` + `focusable: false` 透明浮窗，
 * 仅绑 `onClick` 在窗口态微移/焦点留在主窗时偶发丢合成 click。
 * 统一绑定 `onPointerDown`（防焦点抖动）+ 左键 `onPointerUp` + `onClick` 键盘兜底，300ms 去重防双发。
 */
function useReliableItemHandlers() {
  const lastFiredRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  return (key: string, action: () => void) => {
    const fire = (): void => {
      const now = Date.now();
      if (lastFiredRef.current.key === key && now - lastFiredRef.current.at < 300) return;
      lastFiredRef.current = { key, at: now };
      action();
    };
    return {
      onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
      },
      onPointerUp: (e: PointerEvent<HTMLButtonElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        fire();
      },
      onClick: (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        fire();
      },
    };
  };
}

export function HudSpeedMenu(props: {
  readonly state: PlaybackState | null;
  readonly onClose: () => void;
}): JSX.Element {
  const bindItem = useReliableItemHandlers();
  return (
    <>
      {SPEEDS.map((s) => (
        <button
          key={s}
          type="button"
          className="hud-menu__item"
          data-checked={Math.abs((props.state?.speed ?? 1) - s) < 0.01}
          {...bindItem(`speed:${s}`, () => { void window.hud.setSpeed(s); props.onClose(); })}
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
  const bindItem = useReliableItemHandlers();
  const quarkQualityList = props.snap?.quark?.qualities ?? [];
  if (quarkQualityList.length) {
    const selected = props.snap?.quark?.selectedQuality ?? 'original';
    return (
      <>
        {quarkQualityList.map((q) => (
          <button
            key={q.id}
            type="button"
            className="hud-menu__item"
            data-checked={q.id === selected}
            {...bindItem(`q:${q.id}`, () => {
              if (q.id === selected) {
                props.onClose();
                return;
              }
              window.dispatchEvent(new CustomEvent('sbx-hud-party-toast', { detail: `正在切换至 ${q.label}…` }));
              /* v5.1.6：必须先发出 IPC 再关菜单，避免窗口态 SW_HIDE 抢跑打断点击链 */
              const req = window.hud.setQuality(q.id);
              props.onClose();
              void req.then((r) => {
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
            })}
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
            type="button"
            className="hud-menu__item"
            data-checked={t.selected}
            {...bindItem(`vt:${t.id}`, () => { void window.hud.setTrack('video', t.id); props.onClose(); })}
          >
            <span>{trackLabel(t)}</span>
            {t.selected ? <span>✓</span> : null}
          </button>
        ))}
      </>
    );
  }
  return <button type="button" className="hud-menu__item" disabled>这条线路只有一档清晰度</button>;
}

export function HudAudioMenu(props: {
  readonly audioTracks: readonly MediaTrack[];
  readonly onClose: () => void;
}): JSX.Element {
  const bindItem = useReliableItemHandlers();
  if (!props.audioTracks.length) {
    return <button type="button" className="hud-menu__item" disabled>没有可选音轨</button>;
  }
  return (
    <>
      {props.audioTracks.map((t) => (
        <button
          key={t.id}
          type="button"
          className="hud-menu__item"
          data-checked={t.selected}
          {...bindItem(`at:${t.id}`, () => { void window.hud.setTrack('audio', t.id); props.onClose(); })}
        >
          <span>{t.title || t.lang || `音轨 ${t.id}`}</span>
          {t.selected ? <span>✓</span> : null}
        </button>
      ))}
    </>
  );
}
