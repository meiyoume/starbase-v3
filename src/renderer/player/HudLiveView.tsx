/**
 * **全屏直播 HUD 视图**（Phase 4 从 Hud.tsx 独立抽离）。
 * 含直播专用顶栏/底栏、画质菜单与 30ms 节流音量滑块。
 */
import { useEffect, useRef, useState, type CSSProperties, type JSX, type RefObject } from 'react';
import type { HudMenuKind, LivePlayMeta, LiveQuality } from '../../shared/ipc-contract';
import { HUD_HIT_LAYER_BG } from '../../shared/constants';
import { HudWatchPartyBadge, HudWatchPartyToast } from './HudWatchParty';

export interface HudLiveViewProps {
  readonly live: LivePlayMeta;
  readonly menu: HudMenuKind | null;
  readonly isFullscreen: boolean;
  readonly menuStyle: CSSProperties;
  readonly menuAnchor: RefObject<HTMLDivElement>;
  readonly menuEl: RefObject<HTMLDivElement>;
  readonly qualityError: string;
  readonly onStepLive: (delta: number) => void;
  readonly onToggleQualityMenu: (el: HTMLElement | null) => void;
  readonly onDoCctvLogin: () => void;
  readonly onPickLiveQuality: (q: LiveQuality) => void;
  readonly onCloseMenu: () => void;
}

export function HudLiveView(props: HudLiveViewProps): JSX.Element {
  const { live, menu, isFullscreen, menuStyle, menuAnchor, menuEl, qualityError } = props;
  const [localVol, setLocalVol] = useState(live.volume);
  const lastSendAt = useRef(0);
  const pendingVolTimer = useRef<number | null>(null);

  useEffect(() => {
    setLocalVol(live.volume);
  }, [live.volume]);

  useEffect(() => () => {
    if (pendingVolTimer.current !== null) window.clearTimeout(pendingVolTimer.current);
  }, []);

  const changeVolume = (v: number): void => {
    const clamped = Math.max(0, Math.min(100, Math.round(v)));
    setLocalVol(clamped);
    const now = Date.now();
    if (now - lastSendAt.current >= 30) {
      lastSendAt.current = now;
      void window.hud.liveVolume(clamped);
    } else {
      if (pendingVolTimer.current !== null) window.clearTimeout(pendingVolTimer.current);
      pendingVolTimer.current = window.setTimeout(() => {
        pendingVolTimer.current = null;
        lastSendAt.current = Date.now();
        void window.hud.liveVolume(clamped);
      }, 30);
    }
  };

  const liveQuality = live.qualities.find((q) => q.id === live.qualityId)
    ?? live.qualities.find((q) => q.selected);

  return (
    <div
      style={{ position: 'absolute', inset: 0, background: HUD_HIT_LAYER_BG }}
      onPointerDownCapture={(e) => {
        if (!menu) return;
        const t = e.target as HTMLElement | null;
        if (t && t.closest('[data-menu-keep]')) return;
        props.onCloseMenu();
      }}
    >
      <HudWatchPartyToast />
      <div
        className="hud-top"
        data-menu-keep="1"
        style={{ display: 'flex', alignItems: 'center', gap: 12 }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div className="hud-title">{live.channelName}</div>
        <span className="hud-tag">{live.index + 1}/{live.total}</span>
        {live.videoWidth > 0 ? (
          <span className="hud-tag">{live.videoWidth}×{live.videoHeight}</span>
        ) : null}
        {liveQuality ? <span className="hud-tag">{liveQuality.label}</span> : null}
        {live.muted ? <span className="hud-tag" style={{ color: '#ffb4a2' }}>已静音</span> : null}
        <HudWatchPartyBadge />
        <div style={{ flex: 1 }} />
        <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
          退出全屏
        </button>
      </div>

      <div
        className="hud-bottom"
        data-open={menu !== null}
        data-menu-keep="1"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div className="hud-bar" ref={menuAnchor} data-menu-keep="1">
          <button className="hud-btn" onClick={() => props.onStepLive(-1)} title="上一台">◀ 上一台</button>
          <button className="hud-btn" onClick={() => props.onStepLive(1)} title="下一台">下一台 ▶</button>
          <span className="hud-time">
            {live.kind === 'cctv' ? '央视直播' : live.kind === 'satellite' ? '精选卫视' : '自定义源'}
          </span>

          <div style={{ flex: 1 }} />

          <button
            className="hud-btn hud-btn--icon"
            data-role="hud-live-mute"
            onClick={() => changeVolume(localVol === 0 ? 70 : 0)}
            title={localVol === 0 ? '恢复音量' : '静音'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
              {localVol === 0 ? (
                <path d="M16 9.5l5 5M21 9.5l-5 5" />
              ) : (
                <>
                  <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
                  <path d="M18.4 6.4a8.5 8.5 0 0 1 0 11.2" />
                </>
              )}
            </svg>
          </button>
          <input
            className="hud-vol"
            type="range" min={0} max={100} step={1}
            value={localVol}
            onChange={(e) => changeVolume(Number(e.target.value))}
            onWheel={(e) => { e.preventDefault(); changeVolume(localVol + (e.deltaY < 0 ? 5 : -5)); }}
            aria-label="音量"
          />

          {live.kind === 'cctv' ? (
            <button
              className="hud-btn"
              data-on={menu === 'quality'}
              onClick={(e) => props.onToggleQualityMenu(e.currentTarget)}
              title="画质"
            >
              画质{liveQuality ? ` · ${liveQuality.label}` : ''}
            </button>
          ) : null}

          {live.kind === 'cctv' && !live.loggedIn ? (
            <button
              className="hud-btn"
              style={{ color: '#ffd08a' }}
              onClick={props.onDoCctvLogin}
              title="登录央视解锁 1080P / 蓝光"
            >
              🔒 登录解锁 1080P
            </button>
          ) : null}

          <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
            退出
          </button>
        </div>
      </div>

      {menu === 'quality' ? (
        <div
          ref={menuEl}
          className="hud-menu"
          data-fs={isFullscreen}
          data-role="hud-menu"
          data-menu-keep="1"
          style={menuStyle}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {live.qualities.length === 0 ? (
            <button className="hud-menu__item" disabled>播放器还没给出清晰度列表</button>
          ) : (
            live.qualities.map((q) => {
              const locked = q.requiresLogin && !live.loggedIn;
              const checked = q.id === live.qualityId || q.selected;
              return (
                <button
                  key={q.id}
                  className="hud-menu__item"
                  data-checked={checked}
                  onClick={() => props.onPickLiveQuality(q)}
                >
                  <span>{q.label}</span>
                  {locked ? <span style={{ color: '#ffd08a' }}>🔒 登录解锁</span> : checked ? <span>✓</span> : null}
                </button>
              );
            })
          )}
          {qualityError ? <div className="hud-menu__note">⚠ {qualityError}</div> : null}
          {!live.loggedIn ? (
            <button
              className="hud-menu__item"
              style={{ color: '#ffd08a' }}
              onClick={() => { props.onCloseMenu(); props.onDoCctvLogin(); }}
            >
              <span>登录央视解锁 1080P / 蓝光</span>
              <span>→</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
