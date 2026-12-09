import type { JSX } from 'react';
import type { ThemeMode } from '../../shared/types';

export type NavKey = 'discover' | 'quark' | 'live' | 'library' | 'settings';

export interface SidebarProps {
  readonly nav: NavKey;
  readonly onNav: (k: NavKey) => void;
  readonly theme?: ThemeMode;
  readonly onTheme?: (t: ThemeMode) => void;
}

/* ============================================================
   线性 SVG 图标（19px，stroke 1.6，圆角端点）
   ------------------------------------------------------------
   为什么不用几何字符（◈ ☁ ◉ ★ ⚙）：
     它们在中文系统里字重/基线各不相同，混在一起像调试占位符。
   ============================================================ */

const S = {
  width: 19,
  height: 19,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

function IconDiscover(): JSX.Element {
  return (
    <svg {...S}>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M15.1 8.9l-1.8 4.4-4.4 1.8 1.8-4.4z" />
    </svg>
  );
}

function IconCloud(): JSX.Element {
  return (
    <svg {...S}>
      <path d="M7 18h10a3.5 3.5 0 0 0 .4-6.98A5.5 5.5 0 0 0 6.6 9.2 4 4 0 0 0 7 18z" />
      <path d="M12 15.2V10.6M12 10.6l-1.9 1.9M12 10.6l1.9 1.9" />
    </svg>
  );
}

function IconLive(): JSX.Element {
  return (
    <svg {...S}>
      <rect x="2.5" y="6" width="19" height="14" rx="3" />
      <path d="M8 3.5l4 2.5 4-2.5" />
      <circle cx="12" cy="13" r="2.4" />
    </svg>
  );
}

function IconHistory(): JSX.Element {
  return (
    <svg {...S}>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
      <path d="M3.2 3.6v4.6h4.6" />
      <path d="M12 8v4.3l3 1.8" />
    </svg>
  );
}

function IconSettings(): JSX.Element {
  return (
    <svg {...S}>
      <circle cx="12" cy="12" r="2.9" />
      <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" />
    </svg>
  );
}

function IconSun(): JSX.Element {
  return (
    <svg {...S} width={17} height={17}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.6v2.1M12 19.3v2.1M2.6 12h2.1M19.3 12h2.1M5.7 5.7l1.5 1.5M16.8 16.8l1.5 1.5M18.3 5.7l-1.5 1.5M7.2 16.8l-1.5 1.5" />
    </svg>
  );
}

function IconMoon(): JSX.Element {
  return (
    <svg {...S} width={17} height={17}>
      <path d="M20.4 14.2A8.4 8.4 0 0 1 9.8 3.6a8.4 8.4 0 1 0 10.6 10.6z" />
    </svg>
  );
}

/**
 * **品牌标：渐变星芒**（设计稿同款：靛蓝 → 蓝 → 天蓝，白色实心星芒 + 小星点）。
 *
 * 之前那版是深海军蓝渐变，在白色画布上显得发闷；
 * 设计稿用的是更亮的 `indigo-500 → blue-600 → sky-500`，
 * 36px 圆角方块 + 柔和蓝投影，在白底上有一点点"品牌光源"的感觉。
 */
function BrandMark(): JSX.Element {
  return (
    <div
      className="grid h-9 w-9 place-items-center rounded-xl transition-transform"
      style={{
        background: 'linear-gradient(135deg, #6366f1 0%, #2563eb 52%, #0ea5e9 100%)',
        boxShadow: '0 2px 10px rgba(37, 99, 235, 0.28), inset 0 1px 0 rgba(255,255,255,.18)',
      }}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
        {/* 四角星芒（与设计稿 d 属性一致） */}
        <path
          d="M12 2.5L14.4 9.6L21.5 12L14.4 14.4L12 21.5L9.6 14.4L2.5 12L9.6 9.6L12 2.5Z"
          fill="#ffffff"
          fillOpacity="0.96"
        />
        <circle cx="18.2" cy="5.8" r="1.4" fill="#ffffff" fillOpacity="0.85" />
      </svg>
    </div>
  );
}

const ITEMS: ReadonlyArray<{ key: NavKey; label: string; icon: () => JSX.Element }> = [
  { key: 'discover', label: '发现', icon: IconDiscover },
  { key: 'quark', label: '网盘', icon: IconCloud },
  { key: 'live', label: '直播', icon: IconLive },
  { key: 'library', label: '记录', icon: IconHistory },
];

/**
 * **左侧导航栏**（固定 68px，无边框）。
 *
 * 结构：品牌标 → 四个主入口 → 弹性空隙 → 主题切换 → 设置。
 * 通体靠"柔和微光胶囊 + 左侧指示条"表达选中，不用任何边框。
 */
export function Sidebar(props: SidebarProps): JSX.Element {
  const theme = props.theme ?? 'dark';
  return (
    <nav
      className="app-chrome app-no-drag flex shrink-0 flex-col items-stretch py-2.5"
      style={{
        width: 'var(--sidebar-w)',
        background: 'var(--surface)',
        /** 右侧只用极淡的分割（不画粗边框） */
        borderRight: '1px solid var(--line)',
      }}
    >
      {/* 品牌标（可点回直播页 —— 与设计稿一致） */}
      <div className="mb-4 flex flex-col items-center">
        <button
          title="星幕影院 V3"
          className="transition-transform hover:scale-105"
          style={{ background: 'transparent', border: 0, padding: 0, cursor: 'pointer' }}
          onClick={() => props.onNav('live')}
        >
          <BrandMark />
        </button>
      </div>

      {/* 主入口 */}
      <div className="flex flex-1 flex-col gap-1 px-1">
        {ITEMS.map((it) => (
          <div
            key={it.key}
            className="nav-item"
            data-nav={it.key}
            data-active={props.nav === it.key}
            title={it.label}
            onClick={() => props.onNav(it.key)}
          >
            <it.icon />
            <span className="text-[11px] leading-none tracking-tight">{it.label}</span>
          </div>
        ))}
      </div>

      {/* 底部：主题切换 + 设置 */}
      <div className="flex flex-col gap-1 px-1 pt-2">
        <div
          className="nav-item"
          data-role="theme-toggle"
          title={theme === 'dark' ? '切换为白天白色主题' : '切换为影院暗黑主题'}
          onClick={() => props.onTheme?.(theme === 'dark' ? 'light' : 'dark')}
        >
          {theme === 'dark' ? <IconSun /> : <IconMoon />}
          <span className="text-[11px] leading-none">{theme === 'dark' ? '浅色' : '深色'}</span>
        </div>
        <div
          className="nav-item"
          data-nav="settings"
          data-active={props.nav === 'settings'}
          title="设置"
          onClick={() => props.onNav('settings')}
        >
          <IconSettings />
          <span className="text-[11px] leading-none">设置</span>
        </div>
      </div>
    </nav>
  );
}
