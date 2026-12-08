import type { JSX } from 'react';

export type NavKey = 'discover' | 'quark' | 'live' | 'library' | 'settings';

export interface SidebarProps {
  readonly nav: NavKey;
  readonly onNav: (k: NavKey) => void;
  readonly railOpen: boolean;
  readonly onToggleRail: () => void;
  /** 进入播放页时收成图标条 */
  readonly collapsed: boolean;
}

/** 严格 4 个核心入口 + 底部设置（其余一律不做，别堆运维杂项） */
const ITEMS: ReadonlyArray<{ key: NavKey; label: string; icon: string }> = [
  { key: 'discover', label: '发现大厅', icon: '◈' },
  { key: 'quark', label: '夸克网盘', icon: '☁' },
  { key: 'live', label: '电视台直播', icon: '◉' },
  { key: 'library', label: '观影记录与收藏', icon: '★' },
];

export function Sidebar(props: SidebarProps): JSX.Element {
  const iconOnly = props.collapsed || !props.railOpen;
  return (
    <nav
      className="flex shrink-0 flex-col border-r py-3"
      style={{
        width: iconOnly ? 64 : 224,
        borderColor: 'var(--line)',
        background: 'var(--surface)',
        transition: 'width 180ms ease',
      }}
    >
      <div className="mb-4 flex items-center gap-2 px-4">
        <div
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[13px] font-bold text-white"
          style={{ background: 'var(--brand)' }}
        >
          星
        </div>
        {!iconOnly ? <div className="text-[14px] font-semibold">星幕影院</div> : null}
      </div>

      <div className="flex flex-1 flex-col gap-1 px-2">
        {ITEMS.map((it) => (
          <div
            key={it.key}
            className="nav-item"
            data-active={props.nav === it.key}
            title={iconOnly ? it.label : undefined}
            onClick={() => props.onNav(it.key)}
          >
            <span className="w-5 shrink-0 text-center text-[15px]">{it.icon}</span>
            {!iconOnly ? <span className="truncate text-[13.5px]">{it.label}</span> : null}
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-1 px-2">
        <div
          className="nav-item"
          data-active={props.nav === 'settings'}
          title={iconOnly ? '设置' : undefined}
          onClick={() => props.onNav('settings')}
        >
          <span className="w-5 shrink-0 text-center text-[15px]">⚙</span>
          {!iconOnly ? <span className="text-[13.5px]">设置</span> : null}
        </div>
        <div className="nav-item" title="展开/收起侧栏" onClick={props.onToggleRail}>
          <span className="w-5 shrink-0 text-center text-[13px]">{props.railOpen ? '«' : '»'}</span>
          {!iconOnly ? <span className="text-[12px] opacity-70">收起侧栏</span> : null}
        </div>
      </div>
    </nav>
  );
}
