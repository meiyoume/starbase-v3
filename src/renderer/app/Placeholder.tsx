import type { JSX } from 'react';
import type { NavKey } from './Sidebar';

export interface PlaceholderProps {
  readonly nav: NavKey;
  readonly onOpenLocal: () => void;
  /** 切到网盘页（点「粘贴夸克链接」时用） */
  readonly onGoQuark?: () => void;
  /** 切到直播页 */
  readonly onGoLive?: () => void;
}

/**
 * 空状态 / 引导页。
 *
 * 只放**面向用户**的能力说明与可立刻执行的动作。
 * 不写实现细节（内核、转发、并发数、内部阶段名之类），
 * 也**不放任何假数据**（假海报、假观看记录）——
 * 用户打开软件看到"没数据但能马上开始"比看到一堆点不动的假卡片好得多。
 */

interface Guide {
  readonly title: string;
  readonly subtitle: string;
  readonly steps: ReadonlyArray<{ readonly icon: JSX.Element; readonly text: string }>;
}

const S = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

const IconLink = (): JSX.Element => (
  <svg {...S} width="16" height="16" viewBox="0 0 24 24">
    <path d="M9.5 14.5l5-5" />
    <path d="M13 6.5l1.2-1.2a3.6 3.6 0 0 1 5.1 5.1L18.1 11.6" />
    <path d="M11 17.5l-1.2 1.2a3.6 3.6 0 0 1-5.1-5.1L5.9 12.4" />
  </svg>
);

const IconDrop = (): JSX.Element => (
  <svg {...S} width="16" height="16" viewBox="0 0 24 24">
    <path d="M12 3v11m0 0l3.6-3.6M12 14l-3.6-3.6" />
    <path d="M4.5 16.5v2A2.5 2.5 0 0 0 7 21h10a2.5 2.5 0 0 0 2.5-2.5v-2" />
  </svg>
);

const IconSpark = (): JSX.Element => (
  <svg {...S} width="16" height="16" viewBox="0 0 24 24">
    <path d="M12 3.2l1.9 4.9 4.9 1.9-4.9 1.9L12 16.8l-1.9-4.9L5.2 10l4.9-1.9z" />
    <path d="M18.2 16.4l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
  </svg>
);

const COPY: Record<Exclude<NavKey, 'settings'>, Guide> = {
  discover: {
    title: '开始观影',
    subtitle: '三种方式，立刻有画面',
    steps: [
      { icon: <IconLink />, text: '把夸克分享链接粘贴到顶部命令栏，回车即播' },      { icon: <IconDrop />, text: '把本地视频文件直接拖进窗口' },
      { icon: <IconSpark />, text: '热门影单与发现大厅正在准备中' },
    ],
  },
  quark: {
    title: '夸克网盘',
    subtitle: '登录后可直接播放网盘里的影片',
    steps: [
      { icon: <IconLink />, text: '扫码登录，凭证用 Windows 系统加密保存在本机' },
      { icon: <IconDrop />, text: '支持顶部粘贴分享链接开播，多集自动列选集' },
      { icon: <IconSpark />, text: '边下边看的滚动缓存，退播后自动清理临时文件' },
    ],
  },
  live: {
    title: '电视台直播',
    subtitle: '央视 18 台 + 精选卫视，点即播',
    steps: [
      { icon: <IconSpark />, text: '进入本页会自动起播第一个频道' },
      { icon: <IconLink />, text: '登录央视网可解锁 1080P 高清画质' },
      { icon: <IconDrop />, text: '也支持添加自己的 M3U / TXT 直播源' },
    ],
  },
  library: {
    title: '观影记录',
    subtitle: '这里会保存你看过的影片与播放进度',
    steps: [
      { icon: <IconSpark />, text: '继续观看与收藏夹正在准备中' },
      { icon: <IconLink />, text: '现在就可以从网盘或直播开始播放' },
      { icon: <IconDrop />, text: '本地视频拖进来也会被记录下来' },
    ],
  },
};

export function Placeholder(props: PlaceholderProps): JSX.Element {
  const key = props.nav === 'settings' ? 'discover' : props.nav;
  const c = COPY[key];

  return (
    <div className="grid h-full place-items-center p-8">
      <div className="w-full max-w-[460px] text-center">
        {/* 图标：浅蓝圆角底 + 主题蓝星芒 */}
        <div className="mb-5 flex justify-center">
          <div
            className="grid h-14 w-14 place-items-center rounded-2xl"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3.2l1.9 4.9 4.9 1.9-4.9 1.9L12 16.8l-1.9-4.9L5.2 10l4.9-1.9z" />
              <path d="M18.2 16.4l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
            </svg>
          </div>
        </div>

        <div className="mb-1.5 text-[19px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
          {c.title}
        </div>
        <div className="mb-7 text-[12.5px]" style={{ color: 'var(--ink-soft)' }}>
          {c.subtitle}
        </div>

        {/* 三条引导：左图标 + 右文字，左对齐成一组 */}
        <div
          className="mb-7 space-y-2.5 rounded-2xl p-4 text-left"
          style={{ background: 'var(--surface-2)' }}
        >
          {c.steps.map((s) => (
            <div key={s.text} className="flex items-start gap-2.5">
              <span className="mt-0.5 shrink-0" style={{ color: 'var(--accent)' }}>{s.icon}</span>
              <span className="text-[12.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                {s.text}
              </span>
            </div>
          ))}
        </div>

        <div className="flex items-center justify-center gap-2">
          {props.nav === 'live' && props.onGoLive ? (
            <button className="btn btn-primary" onClick={props.onGoLive}>去看直播</button>
          ) : null}
          {props.nav === 'quark' && props.onGoQuark ? (
            <button className="btn btn-primary" onClick={props.onGoQuark}>打开网盘</button>
          ) : null}
          <button
            className={props.nav === 'live' || props.nav === 'quark' ? 'btn' : 'btn btn-primary'}
            onClick={props.onOpenLocal}
          >
            播放本地视频
          </button>
        </div>
      </div>
    </div>
  );
}
