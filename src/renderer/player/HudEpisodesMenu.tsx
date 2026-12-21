/**
 * **全屏 HUD「选集 / 切目录」面板**（v4.6.6）。
 *
 * 用户明确要求：不用退出全屏就能换集、进子文件夹（如 `001-176` ↔ `177+`）。
 * 数据来自 `HudSnapshot.episodes / epIndex / shareBrowse`（主进程由 `QuarkService.hudEpisodes()`
 * 提供），点击后分别走 `hud:selectEpisode`（同目录切集）与 `hud:playBrowsedEpisode`（切子目录）。
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { ShareBrowseContext, ShareEpisode } from '../../shared/ipc-contract';

/** HUD preload 注入的最小桥（只声明本组件用到的部分） */
interface HudEpisodeBridge {
  selectEpisode(index: number): Promise<unknown>;
}
const hud = (): HudEpisodeBridge => (window as unknown as { hud: HudEpisodeBridge }).hud;

export interface HudEpisodesMenuProps {
  readonly episodes: readonly ShareEpisode[];
  readonly epIndex: number;
  readonly browse: ShareBrowseContext | null;
  readonly onClose: () => void;
  readonly onSwitchDir: (pdirFid: string, crumbs: readonly { readonly fid: string; readonly name: string }[]) => Promise<void>;
  readonly dirVideos: readonly { readonly name: string }[] | null;
  readonly dirLoading: boolean;
}

/** 面板本体：纯展示 + 回调，不做 IPC（便于单测与复用） */
export function HudEpisodesPanel(props: HudEpisodesMenuProps): JSX.Element {
  const [filter, setFilter] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const eps = props.dirVideos ?? props.episodes;
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const rows = eps.map((e, i) => ({ name: e.name, i }));
    return q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows;
  }, [eps, filter]);

  /* 打开时滚到当前集 */
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-current="1"]');
    el?.scrollIntoView({ block: 'center' });
  }, []);

  const crumbs = props.browse?.crumbs ?? [];
  return (
    <div data-role="hud-episodes-panel" style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 300 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 12.5, color: '#94a3b8' }}>选集</span>
        <span style={{ fontSize: 11.5, color: '#64748b' }}>{props.epIndex + 1} / {Math.max(1, props.episodes.length)}</span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="hud-btn"
          data-role="hud-episodes-close"
          onClick={props.onClose}
          title="收起选集"
        >收起</button>
      </div>

      {crumbs.length > 1 ? (
        <div data-role="hud-episodes-crumbs" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {crumbs.map((c, i) => {
            const active = i === crumbs.length - 1;
            return (
              <button
                key={c.fid}
                type="button"
                className="hud-btn"
                data-on={active}
                data-role="hud-episodes-crumb"
                disabled={active}
                onClick={() => { void props.onSwitchDir(c.fid, crumbs.slice(0, i + 1)); }}
              >{c.name}</button>
            );
          })}
        </div>
      ) : null}

      {(props.browse?.folders.length ?? 0) > 0 ? (
        <div data-role="hud-episodes-folders" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {(props.browse?.folders ?? []).map((f) => (
            <button
              key={f.fid}
              type="button"
              className="hud-btn"
              data-role="hud-episodes-folder"
              onClick={() => { void props.onSwitchDir(f.fid, [...crumbs, { fid: f.fid, name: f.name }]); }}
            >📁 {f.name}</button>
          ))}
        </div>
      ) : null}

      <input
        className="hud-input"
        data-role="hud-episodes-filter"
        placeholder="搜索集数…"
        value={filter}
        onFocus={() => { void window.hud.hudTypingFocus(true).catch(() => { /* */ }); }}
        onBlur={() => { void window.hud.hudTypingFocus(false).catch(() => { /* */ }); }}
        onChange={(e) => setFilter(e.target.value)}
      />

      <div
        ref={listRef}
        data-role="hud-episodes-list"
        style={{ maxHeight: '46vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}
      >
        {props.dirLoading ? (
          <div style={{ fontSize: 12, color: '#94a3b8', padding: '8px 4px' }}>正在读取目录…</div>
        ) : shown.length === 0 ? (
          <div style={{ fontSize: 12, color: '#94a3b8', padding: '8px 4px' }}>没有匹配的集数</div>
        ) : shown.map((r) => {
          const isCurrent = props.dirVideos === null && r.i === props.epIndex;
          return (
            <button
              key={`${r.i}-${r.name}`}
              type="button"
              className="hud-btn"
              data-role="hud-episode-row"
              data-current={isCurrent ? '1' : '0'}
              data-on={isCurrent}
              onClick={() => {
                if (props.dirVideos !== null) {
                  void (window as unknown as { hud: { playBrowsedEpisode(index: number): Promise<unknown> } }).hud.playBrowsedEpisode(r.i);
                } else {
                  void hud().selectEpisode(r.i);
                }
                props.onClose();
              }}
              title={r.name}
              style={{ textAlign: 'left', justifyContent: 'flex-start', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >{isCurrent ? '▶ ' : ''}{r.i + 1}. {r.name}</button>
          );
        })}
      </div>
    </div>
  );
}
