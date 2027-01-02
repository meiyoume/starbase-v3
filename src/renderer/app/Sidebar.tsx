import { memo, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { QuarkAccountStatus } from '../../shared/ipc-contract';
import type { ThemeMode } from '../../shared/types';
import { uiStore } from '../store/ui-store';
import { useStore } from '../store/create-store';
import { bridge } from './bridge';

export type NavKey = 'discover' | 'quark' | 'live' | 'library' | 'settings';

export interface SidebarProps {
  readonly nav: NavKey;
  readonly onNav: (k: NavKey) => void;
  readonly theme?: ThemeMode;
  readonly onTheme?: (t: ThemeMode) => void;
  /** 点「播放本地视频」 */
  readonly onOpenLocal?: () => void;
  /** 点「搜盘源管理」 */
  readonly onPanManage?: () => void;
  /** 渲染层量到的侧栏真实宽度（DIP）变化时回调（主进程几何护栏靠它） */
  readonly onWidthChange?: (dip: number) => void;
  /**
   * **有新版本待处理**（v3.5.0）。
   * 为 true 时「设置」旁显示一个小圆点 —— 只在有新版本（待下载或待安装）时出现，
   * 已是最新 / 网络异常时完全静默。
   */
  readonly updateReady?: boolean;
}

/* ============================================================
   图标（18px，stroke 1.8，圆角端点 —— 与设计稿 ICONS 一致）
   ============================================================ */

const S = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

function Ic(props: { d: string; children?: JSX.Element; size?: number }): JSX.Element {
  return (
    <svg {...S} width={props.size ?? 18} height={props.size ?? 18}>
      <path d={props.d} />
      {props.children}
    </svg>
  );
}

/** 四角星芒（品牌标，实心填充） */
function BrandMark(): JSX.Element {
  return (
    <div className="logo">
      <svg viewBox="0 0 24 24">
        <path d="M12 1.5c.9 6 4.5 9.6 10.5 10.5-6 .9-9.6 4.5-10.5 10.5C11.1 16.5 7.5 12.9 1.5 12 7.5 11.1 11.1 7.5 12 1.5Z" />
      </svg>
    </div>
  );
}

const ICON = {
  compass: 'M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm3.8 5.7-2.1 5.5-5.5 2.1 2.1-5.5 5.5-2.1Z',
  cloud: 'M17.5 19H8a6 6 0 1 1 5.7-7.9h.3a4 4 0 0 1 3.5-2.1 5 5 0 0 1 0 10Z',
  tv: 'M5 7h14a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3Zm12-5-5 5-5-5',
  history: 'M3 12a9 9 0 1 0 3-6.7M3 8h5V3m4 4v5l3.5 2',
  settings:
    'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z',
  'file-video': 'M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2ZM14 2v6h6M10 11.5l4.5 2.5-4.5 2.5v-5Z',
  layers: 'm12 2 10 5-10 5L2 7l10-5Zm-10 10 10 5 10-5M2 17l10 5 10-5',
  sun: 'M12 8v0a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
  moon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z',
  qr: 'M4 4h5v5H4V4Zm11 0h5v5h-5V4ZM4 15h5v5H4v-5Zm13 3h1m2-3v1m-6 1v3m3-9v1',
  check: 'M20 6 9 17l-5-5',
} as const;

const BROWSER_ITEMS: ReadonlyArray<{ key: NavKey; label: string; icon: keyof typeof ICON; kbd?: string }> = [
  { key: 'discover', label: '发现', icon: 'compass', kbd: 'Alt 1' },
  { key: 'quark', label: '网盘', icon: 'cloud', kbd: 'Alt 2' },
  { key: 'live', label: '直播', icon: 'tv' },
  { key: 'library', label: '记录', icon: 'history', kbd: 'Alt 4' },
];

/** 字节 → 人类可读容量（1 位小数，TB/GB 自动选） */
function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '未知';
  const tb = n / (1024 ** 4);
  if (tb >= 1) return tb.toFixed(1) + ' TB';
  const gb = n / (1024 ** 3);
  if (gb >= 1) return gb.toFixed(1) + ' GB';
  const mb = n / (1024 ** 2);
  return mb.toFixed(0) + ' MB';
}

/**
 * **左侧导航栏**（240px；窗口 ≤980px 时 CSS 自动折叠成 76px 图标模式）。
 *
 * 三块：品牌区 → 分组导航（浏览 / 快捷）→ 底部账号卡 + 设置/主题。
 *
 * ⚠ **必须把真实宽度回报主进程**（`stage:setSidebarWidth`）：
 * 主进程的几何护栏要拿它算视频区左边界；写死任何一个值都会在折叠态下翻车。
 */
export const Sidebar = memo(function Sidebar(props: SidebarProps): JSX.Element {
  const theme = props.theme ?? 'light';
  const ref = useRef<HTMLElement | null>(null);
  const [acct, setAcct] = useState<QuarkAccountStatus | null>(null);
  const reported = useRef(0);

  /** 实时量宽度并上报（ResizeObserver：折叠/展开/窗口缩放都能抓） */
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const report = (): void => {
      try {
        const w = Math.round(el.getBoundingClientRect().width);
        if (w <= 0 || w === reported.current) return;
        reported.current = w;
        props.onWidthChange?.(w);
      } catch { /* 量不到就算了，主进程有默认值兜底 */ }
    };
    report();
    let ro: ResizeObserver | null = null;
    try {
      ro = new ResizeObserver(report);
      ro.observe(el);
    } catch { /* 老内核没有 RO 就只量一次 */ }
    return () => {
      try { ro?.disconnect(); } catch { /* */ }
    };
  }, [props.onWidthChange]);

  const quarkReloadSeed = useStore(uiStore, (s) => s.quarkReloadSeed);

  /** 账号卡：真实读 `quark:status`（未登录时 30s 轮询以捕捉扫码完成；已登录降低到 3 分钟；登录/退出变更秒级刷新） */
  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    const pull = (): void => {
      bridge().invoke('quark:status').then((s) => {
        if (!alive) return;
        setAcct(s);
        timer = window.setTimeout(pull, s?.loggedIn ? 180_000 : 30_000);
      }).catch(() => {
        if (!alive) return;
        setAcct(null);
        timer = window.setTimeout(pull, 30_000);
      });
    };
    pull();
    return () => { alive = false; if (timer !== null) window.clearTimeout(timer); };
  }, [quarkReloadSeed]);

  const logged = !!acct?.loggedIn;
  const used = acct?.usedBytes ?? -1;
  const total = acct?.totalBytes ?? -1;
  const pct = used >= 0 && total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const initial = (acct?.nickname || '夸').trim().slice(0, 1);

  return (
    <nav ref={ref} className="side app-chrome app-no-drag" data-role="sidebar">
      {/* 品牌 */}
      <div className="brand">
        <BrandMark />
        <div className="brand-txt">
          <div className="brand-name">
            星幕影院<em>V3</em>
          </div>
          <div className="brand-sub">你的私人桌面影院</div>
        </div>
      </div>

      {/* 浏览 */}
      <div className="nav-label">浏览</div>
      <div className="side-nav">
        {BROWSER_ITEMS.map((it) => (
          <button
            key={it.key}
            type="button"
            className="side-item"
            data-nav={it.key}
            data-active={props.nav === it.key}
            title={it.label}
            onClick={() => props.onNav(it.key)}
          >
            <Ic d={ICON[it.icon]} />
            <span className="lbl">{it.label}</span>
            {it.key === 'live' ? <i className="live-pip" /> : it.kbd ? <kbd>{it.kbd}</kbd> : null}
          </button>
        ))}
      </div>

      {/* 快捷 */}
      <div className="nav-label">快捷</div>
      <div className="side-nav">
        <button type="button" className="side-item" data-role="open-local" title="播放本地视频" onClick={() => props.onOpenLocal?.()}>
          <Ic d={ICON['file-video']} />
          <span className="lbl">播放本地视频</span>
        </button>
        <button type="button" className="side-item" data-role="pan-manage" title="搜盘源管理" onClick={() => props.onPanManage?.()}>
          <Ic d={ICON.layers} />
          <span className="lbl">搜盘源管理</span>
        </button>
      </div>

      <div className="side-spacer" />

      {/* 账号卡：真实夸克状态 */}
      <button
        type="button"
        className="acct"
        data-role="account-card"
        data-logged={logged}
        title={logged ? `${acct?.nickname || '已登录'} · 点击进入网盘` : '点击扫码登录夸克网盘'}
        onClick={() => props.onNav('quark')}
      >
        <div className="avatar">{logged ? initial : '夸'}</div>
        <div className="acct-txt" style={{ minWidth: 0, flex: 1 }}>
          {logged ? (
            <>
              <div className="acct-name">
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {acct?.nickname || '夸克用户'}
                </span>
                {acct?.vip ? <span className="vip">VIP</span> : null}
              </div>
              <div className="cap">
                <i style={{ width: `${pct}%` }} />
              </div>
              <div className="acct-cap">
                {used >= 0 && total > 0
                  ? `${humanBytes(used)} / ${humanBytes(total)}`
                  : acct?.stale
                    ? '状态刷新中…'
                    : '容量未知'}
              </div>
            </>
          ) : (
            <>
              <div className="acct-name">未登录</div>
              <div className="acct-cap">点击扫码登录</div>
            </>
          )}
        </div>
      </button>

      {/* 底脚：设置 + 主题 */}
      <div className="side-foot">
        <button
          type="button"
          className="side-item"
          data-nav="settings"
          data-active={props.nav === 'settings'}
          title={props.updateReady ? '设置 · 有新版本可安装' : '设置'}
          onClick={() => props.onNav('settings')}
        >
          <Ic d={ICON.settings} />
          <span className="lbl">设置</span>
          {/* 有新版本待下载/待安装时的小圆点（v3.5.0） */}
          {props.updateReady ? (
            <span className="side-dot" data-role="update-dot" aria-label="有新版本" />
          ) : null}
        </button>
        <button
          type="button"
          className="side-item"
          style={{ flex: 'none', width: 42, padding: 0, justifyContent: 'center' }}
          data-role="theme-toggle"
          title={theme === 'dark' ? '切换为白天白色主题' : '切换为影院暗黑主题'}
          onClick={() => props.onTheme?.(theme === 'dark' ? 'light' : 'dark')}
        >
          <Ic d={theme === 'dark' ? ICON.sun : ICON.moon} />
        </button>
      </div>
    </nav>
  );
});
