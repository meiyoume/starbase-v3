import type { JSX } from 'react';
import type { NavKey } from './Sidebar';

export interface PlaceholderProps {
  readonly nav: NavKey;
  readonly onOpenLocal: () => void;
}

const COPY: Record<Exclude<NavKey, 'settings'>, { title: string; body: string }> = {
  discover: {
    title: '发现大厅',
    body: '阶段 1 先做播放内核与三层窗口栈。发现大厅的海报墙在后续阶段接片源后填充。',
  },
  quark: {
    title: '夸克网盘',
    body: '阶段 2 接入：低并发防风控的网盘浏览与转存（QUARK_MAX_CONCURRENCY = 2）。',
  },
  live: {
    title: '电视台直播',
    body: '阶段 3 接入：直播源探测与央视内嵌（EmbedEngine 槽位已预留）。',
  },
  library: {
    title: '观影记录与收藏',
    body: '阶段 2 接入：本地存储的观看进度与收藏夹。',
  },
};

export function Placeholder(props: PlaceholderProps): JSX.Element {
  const key = props.nav === 'settings' ? 'discover' : props.nav;
  const c = COPY[key];
  return (
    <div className="grid h-full place-items-center p-8">
      <div className="card max-w-[520px] p-7 text-center">
        <div className="mb-2 text-[17px] font-semibold">{c.title}</div>
        <p className="muted mb-5 text-[13px] leading-relaxed">{c.body}</p>
        <button className="btn btn-primary" onClick={props.onOpenLocal}>
          选择本地视频播放
        </button>
        <p className="muted mt-3 text-[12px]">也可以把视频文件直接拖进窗口。</p>
      </div>
    </div>
  );
}
