/**
 * **全屏 HUD 选集 / 切目录路由**（v4.6.6）。
 *
 * 从 `ipc.ts` 抽出（保持主进程路由文件 < 800 行的守卫）。只做参数校验与
 * 转发，真正的起播仍走 `QuarkService.selectEpisode` / `playShareFile`，
 * 因此与窗口态右侧选集抽屉完全同一条链路。
 */
import { appError, fail, type Result } from '../shared/types';
import type { SharePlayResult } from '../shared/ipc-contract';
import type { QuarkService } from './quark/service';

export interface HudEpisodeDeps {
  readonly quark?: QuarkService;
  readonly run: (
    label: string,
    fn: () => Promise<Result<SharePlayResult>>,
    titleHint?: string,
    opts?: { readonly episodeSwitch?: boolean },
  ) => Promise<Result<SharePlayResult>>;
}

const NO_QUARK = () => fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));

export function hudSelectEpisode(deps: HudEpisodeDeps, index: number): Promise<Result<SharePlayResult>> {
  if (!deps.quark) return Promise.resolve(NO_QUARK());
  return deps.run('全屏切集', () => deps.quark!.selectEpisode(Number(index) || 0), undefined, { episodeSwitch: true });
}

export function hudPlayBrowsedEpisode(deps: HudEpisodeDeps, index: number): Promise<Result<SharePlayResult>> {
  const quark = deps.quark;
  if (!quark) return Promise.resolve(NO_QUARK());
  const page = quark.activeBrowsePage();
  if (!page || page.videos.length === 0) return Promise.resolve(fail(appError('BAD_INPUT', '目录还没加载完，请稍后重试')));
  const idx = Math.max(0, Math.min(Number(index) || 0, page.videos.length - 1));
  return deps.run('全屏目录切集', () => quark.playShareFile({
    shareId: page.shareId,
    passcode: page.passcode,
    stoken: page.stoken,
    shareTitle: page.shareTitle,
    author: page.author,
    pdirFid: page.pdirFid,
    crumbs: page.crumbs,
    folders: page.folders,
    videos: page.videos,
    index: idx,
  }), undefined, { episodeSwitch: true });
}
