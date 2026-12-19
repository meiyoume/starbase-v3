/**
 * 夸克分享选集/文件夹浏览器 Store（v4.4.0，对齐安卓版按文件夹选集体验）。
 *
 * 独立于 `App` 与 `DiscoverPage`：
 *  - 打开弹窗、进出子文件夹、输入集数筛选均不牵动海报墙与 App 重渲染；
 *  - 自带 `browseSeq` 取消令牌：按 Esc / 点 × / 点外部背景 0ms 关窗并作废在途请求。
 */
import type { PanResource } from '../../shared/discover';
import type { ShareBrowsePage } from '../../shared/ipc-contract';
import { createStore } from './create-store';
import type { PlayOrigin } from './playback-store';

export interface ShareBrowserState {
  readonly open: boolean;
  readonly loading: boolean;
  readonly error: string;
  /** 弹窗标题（优先搜索结果标题 / 分享标题） */
  readonly title: string;
  /** 发现页权威片名（用于进播放页时保留标准片名） */
  readonly mediaTitle: string;
  readonly origin: PlayOrigin;
  readonly rawText: string;
  readonly page: ShareBrowsePage | null;
  /** 同批搜索结果候选池（仅用于用户手动点「换下一条源」，绝不自动后台乱切） */
  readonly candidates: readonly PanResource[];
  readonly candidateIndex: number;
  readonly knownDead: readonly string[];
}

export const shareBrowserStore = createStore<ShareBrowserState>({
  open: false,
  loading: false,
  error: '',
  title: '',
  mediaTitle: '',
  origin: 'discover',
  rawText: '',
  page: null,
  candidates: [],
  candidateIndex: 0,
  knownDead: [],
});

let browseSeq = 0;

export const shareBrowserActions = {
  /** 开启一次新的分享目录浏览，返回最新取消令牌 */
  openShare(opts: {
    readonly rawText: string;
    readonly title: string;
    readonly mediaTitle?: string;
    readonly origin: PlayOrigin;
    readonly candidates?: readonly PanResource[];
    readonly candidateIndex?: number;
    readonly knownDead?: readonly string[];
  }): number {
    const seq = ++browseSeq;
    shareBrowserStore.setState({
      open: true,
      loading: true,
      error: '',
      title: opts.title,
      mediaTitle: opts.mediaTitle ?? '',
      origin: opts.origin,
      rawText: opts.rawText,
      page: null,
      candidates: opts.candidates ?? [],
      candidateIndex: opts.candidateIndex ?? 0,
      knownDead: opts.knownDead ?? [],
    });
    return seq;
  },

  /** 在当前已打开的分享里切换子文件夹/返回上级 */
  beginDirLoad(): number {
    const seq = ++browseSeq;
    shareBrowserStore.setState({ loading: true, error: '' });
    return seq;
  },

  isCurrent(seq: number): boolean {
    return seq === browseSeq;
  },

  setPage(seq: number, page: ShareBrowsePage): void {
    if (seq !== browseSeq) return;
    shareBrowserStore.setState((prev) => ({
      open: true,
      loading: false,
      error: '',
      page,
      title: prev.title || page.shareTitle,
    }));
  },

  setError(seq: number, error: string): void {
    if (seq !== browseSeq) return;
    shareBrowserStore.setState({ loading: false, error });
  },

  /** 关闭弹窗并立即作废所有在途目录拉取 */
  close(): void {
    ++browseSeq;
    shareBrowserStore.setState({ open: false, loading: false, error: '' });
  },

  resetAllForTest(): void {
    ++browseSeq;
    shareBrowserStore.reset();
  },
};
