/**
 * **主进程统一媒体会话编排器（MediaSessionOrchestrator）**（v5.0.0 核心重构）。
 *
 * 职责：
 *  1. 收口所有点播与直播切集/切台/远端同步拉片动作，统一由单调 `mediaEpoch` 与
 *     `PlaybackController.beginPendingSession()` 串行仲裁，彻底消灭 9 条点播入口、
 *     5 条直播入口与渲染层 React Hook 各自为战的竞态；
 *  2. 明确区分 `episode_switch`（一起看连房时禁用断点续播、从 00:00 对齐并 t=0 启用防回弹）
 *     与 `history_resume`（历史续播保留断点）与 `drive_play`（我的网盘起播也 t=0 启用防回弹）；
 *  3. 将原分散在渲染层 `use-watch-party-sync.ts` 的「远端片源拉起」（同目录快切、同账号网盘直连、
 *     子目录匹配、分享兜底、规范化台名切台）统一收口到主进程执行，失败必然清理 pending 态。
 */
import { appError, fail, ok, type Result } from '../../shared/types';
import type { LivePlayMeta, ShareBrowsePage, SharePlayResult } from '../../shared/ipc-contract';
import { decideSharePageMatch } from '../../shared/share-sync-match';
import {
  normalizeLiveChannelKey,
  type WatchPartyMedia,
} from '../../shared/watch-party';
import type { PlaybackController } from '../playback/playback-controller';
import type { QuarkService } from '../quark/service';
import type { LiveService } from '../cctv/live-service';
import type { WatchPartyService } from '../watch-party/service';

export type VodLaunchIntent = 'episode_switch' | 'history_resume' | 'drive_play' | 'share_play';

export interface OrchestratorDeps {
  readonly playback: PlaybackController;
  readonly quark?: QuarkService;
  readonly live?: LiveService;
  readonly watchParty?: WatchPartyService;
  readonly log: (msg: string) => void;
}

export interface RemoteSyncOutcome {
  readonly kind: 'vod' | 'live' | 'noop';
  readonly vod?: SharePlayResult;
  readonly live?: LivePlayMeta;
  readonly title?: string;
}

export class MediaSessionOrchestrator {
  private readonly playback: PlaybackController;
  private readonly quark?: QuarkService;
  private readonly live?: LiveService;
  private readonly watchParty?: WatchPartyService;
  private readonly log: (msg: string) => void;
  private remoteSyncSeq = 0;

  constructor(deps: OrchestratorDeps) {
    this.playback = deps.playback;
    this.quark = deps.quark;
    this.live = deps.live;
    this.watchParty = deps.watchParty;
    this.log = deps.log;
  }

  /**
   * 统一点播拉起入口（分享/选集/切集/我的网盘/历史续播共用）。
   * - `episode_switch`：t=0 立刻开启本地防回弹窗，并在一起看连房时跳过断点续播（双端从 00:00 同步起播）；
   * - `drive_play` / `share_play`：t=0 同样开启防回弹窗（修复此前 `QuarkPage` 点新片被在途旧包反杀的缺口），保留正常断点续播；
   * - `history_resume`：t=0 开启防回弹窗，强制保留历史断点续播（修复此前通过 `playShareFile` 续播被误当切集归零的缺陷）。
   */
  async runQuarkPlay(
    label: string,
    prepare: () => Promise<Result<SharePlayResult>>,
    titleHint?: string,
    opts?: { readonly episodeSwitch?: boolean; readonly intent?: VodLaunchIntent },
  ): Promise<Result<SharePlayResult>> {
    const intent: VodLaunchIntent = opts?.intent
      ?? (opts?.episodeSwitch ? 'episode_switch' : 'share_play');
    const pendingSeq = this.playback.beginPendingSession();

    if (!this.watchParty?.isApplyingRemoteMedia()) {
      this.watchParty?.beginLocalMediaSwitch();
    }

    const prep = await prepare();
    if (!this.playback.isSessionCurrent(pendingSeq)) {
      this.log(`[session] ${label}已在加载期间取消，丢弃结果`);
      return fail(appError('BAD_INPUT', '已取消本次播放'));
    }
    if (!prep.ok) {
      this.log(
        `[session] ${label}失败：${prep.error.code}/${prep.error.message}`
        + (prep.error.detail ? `（${prep.error.detail}）` : ''),
      );
      return prep;
    }

    const hint = String(titleHint || '').trim();
    const isEpisodeSwitch = intent === 'episode_switch';
    return this.playback.playPrepared(
      hint ? { ...prep.data, title: hint } : prep.data,
      pendingSeq,
      { episodeSwitch: isEpisodeSwitch },
    );
  }

  /** 统一点播「上一集 / 下一集」步进（窗口控制栏、快捷键、全屏 HUD 共用） */
  async stepEpisode(delta: number): Promise<Result<SharePlayResult>> {
    if (!this.quark) return fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));
    const eps = this.quark.hudEpisodes();
    if (!eps || eps.episodes.length <= 1) {
      return fail(appError('BAD_INPUT', '当前没有更多剧集可切换'));
    }
    const step = delta >= 0 ? 1 : -1;
    const nextIndex = eps.epIndex + step;
    if (nextIndex < 0 || nextIndex >= eps.episodes.length) {
      return fail(appError('BAD_INPUT', step > 0 ? '已经是最后一集了' : '已经是第一集了'));
    }
    return this.runQuarkPlay(
      step > 0 ? '下一集' : '上一集',
      () => this.quark!.selectEpisode(nextIndex),
      undefined,
      { intent: 'episode_switch', episodeSwitch: true },
    );
  }

  /**
   * 远端一起看切台规范化解析：支持精确 channelId 或跨端规范化台名/ID 匹配（CCTV5+ / CCTV9 / CCTV14 / CCTV16 等）。
   */
  resolveLiveChannelId(media: Extract<WatchPartyMedia, { readonly kind: 'live' }>): string {
    if (!this.live) return media.channelId;
    try {
      const catalog = this.live.catalog();
      if (!Array.isArray(catalog) || catalog.length === 0) return media.channelId;
      const exact = catalog.find((c) => c.id === media.channelId);
      if (exact) return exact.id;
      const wantKeys = [media.title, media.channelId]
        .map((x) => normalizeLiveChannelKey(x || ''))
        .filter(Boolean);
      if (wantKeys.length > 0) {
        const byName = catalog.find((c) => {
          const nk = normalizeLiveChannelKey(c.name);
          const ik = normalizeLiveChannelKey(c.id);
          return wantKeys.some((k) => k === nk || k === ik);
        });
        if (byName) return byName.id;
      }
    } catch { /* catalog 失败时直接回退原 channelId */ }
    return media.channelId;
  }

  /**
   * 主进程内一站式执行远端一起看媒体同步（点播/网盘/直播统一走此出口）：
   *  - 自动带 `remoteSyncSeq` 取消旧任务；
   *  - 成功立即调用 `playback.syncWatchPartyWhenReady()`；
   *  - 任意失败路径自动调用 `watchParty.abortPendingSyncMedia(...)`，彻底杜绝主进程永久卡死。
   */
  async executeRemoteMediaSync(media: WatchPartyMedia): Promise<Result<RemoteSyncOutcome>> {
    const mySeq = ++this.remoteSyncSeq;
    const isStale = () => mySeq !== this.remoteSyncSeq;

    if (media.kind === 'live') {
      const targetId = this.resolveLiveChannelId(media);
      const r = await this.playback.playLiveChannel(targetId);
      if (isStale()) return ok({ kind: 'noop' });
      if (!r.ok) {
        this.watchParty?.abortPendingSync(`同步切台失败：${r.error.message}`);
        return r;
      }
      return ok({ kind: 'live', live: r.data, title: r.data.channelName });
    }

    if (media.kind === 'quark-drive') {
      if (!this.quark) {
        this.watchParty?.abortPendingSync('夸克模块未启动');
        return fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));
      }
      const r = await this.tryRemoteOwnDriveDirect({
        driveFid: media.driveFid,
        ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
        title: media.title,
        ...(media.episodeName ? { episodeName: media.episodeName } : {}),
      });
      if (isStale()) return ok({ kind: 'noop' });
      if (!r.ok) {
        this.watchParty?.abortPendingSync(`网盘同步失败：${r.error.message}`);
        return r;
      }
      this.playback.syncWatchPartyWhenReady();
      return ok({ kind: 'vod', vod: r.data, title: media.title || r.data.title });
    }

    if (media.kind === 'quark-share') {
      if (!this.quark) {
        this.watchParty?.abortPendingSync('夸克模块未启动');
        return fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));
      }
      const r = await this.executeRemoteQuarkShare(media, isStale);
      if (isStale()) return ok({ kind: 'noop' });
      if (!r.ok) {
        this.watchParty?.abortPendingSync(`分享同步失败：${r.error.message}`);
        return r;
      }
      this.playback.syncWatchPartyWhenReady();
      return ok({ kind: 'vod', vod: r.data, title: media.title || r.data.title });
    }

    return ok({ kind: 'noop' });
  }

  private async tryRemoteOwnDriveDirect(opts: {
    readonly driveFid: string;
    readonly drivePdirFid?: string;
    readonly title: string;
    readonly episodeName?: string;
    readonly syncShareMeta?: { readonly shareId: string; readonly passcode: string; readonly ownerTag?: string };
  }): Promise<Result<SharePlayResult>> {
    if (!this.quark) return fail(appError('UNKNOWN', '夸克模块未启动'));
    /* 同网盘目录 0ms 原地热切集 */
    const hudEps = this.quark.hudEpisodes();
    if (hudEps && !hudEps.browseContext && hudEps.episodes.length > 0) {
      const localIdx = hudEps.episodes.findIndex((e) => e.fid === opts.driveFid);
      if (localIdx >= 0) {
        const sr = await this.runQuarkPlay(
          '一起看网盘热切集',
          () => this.quark!.selectEpisode(localIdx),
          opts.title,
          { intent: 'episode_switch' },
        );
        if (sr.ok) return sr;
      }
    }
    return this.runQuarkPlay(
      '一起看网盘直连',
      () => this.quark!.playOwnFile({
        fid: opts.driveFid,
        ...(opts.drivePdirFid ? { pdirFid: opts.drivePdirFid } : {}),
        ...(opts.title ? { dirName: opts.title } : {}),
        ...(opts.episodeName ? { fileName: opts.episodeName } : {}),
        ...(opts.syncShareMeta ? { syncShareMeta: opts.syncShareMeta } : {}),
      }),
      opts.title,
      { intent: 'drive_play' },
    );
  }

  private async executeRemoteQuarkShare(
    media: Extract<WatchPartyMedia, { readonly kind: 'quark-share' }>,
    isStale: () => boolean,
  ): Promise<Result<SharePlayResult>> {
    const q = this.quark!;
    /* 1. 同账号网盘直连零转存快路 */
    if (media.driveFid && media.ownerTag) {
      const myOwnerTag = await q.ensureOwnerTag().catch(() => '');
      if (isStale()) return fail(appError('BAD_INPUT', '已取消'));
      if (myOwnerTag && myOwnerTag === media.ownerTag) {
        const direct = await this.tryRemoteOwnDriveDirect({
          driveFid: media.driveFid,
          ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
          title: media.title,
          ...(media.episodeName ? { episodeName: media.episodeName } : {}),
          syncShareMeta: {
            shareId: media.shareId,
            passcode: media.passcode || '',
            ownerTag: media.ownerTag,
          },
        });
        if (direct.ok || direct.error.code === 'AUTH') return direct;
      }
    }

    /* 2. 同分享同目录 0ms 热切集（校验 pdirFid 匹配并传入真实 folders，杜绝多季同名目录错播） */
    const hudEps = q.hudEpisodes();
    const curCtx = hudEps?.browseContext;
    const samePdir = !media.pdirFid || media.pdirFid === '0' || curCtx?.pdirFid === media.pdirFid;
    if (hudEps && curCtx && curCtx.shareId === media.shareId && samePdir && hudEps.episodes.length > 0) {
      const match = decideSharePageMatch(
        {
          shareId: curCtx.shareId,
          pdirFid: curCtx.pdirFid,
          videos: hudEps.episodes,
          folders: curCtx.folders ?? [],
        } as unknown as ShareBrowsePage,
        media,
      );
      if (match.canPlay && match.exact && match.index >= 0 && match.index < hudEps.episodes.length) {
        const sr = await this.runQuarkPlay(
          '一起看同目录热切集',
          () => q.selectEpisode(match.index),
          media.title,
          { intent: 'episode_switch' },
        );
        if (sr.ok) return sr;
      }
    }

    /* 3. 指定子目录直接浏览并精确匹配 */
    if (media.pdirFid && media.pdirFid !== '0') {
      const pageRes = await q.browseShare({
        rawText: media.shareId,
        shareId: media.shareId,
        passcode: media.passcode || '',
        pdirFid: media.pdirFid,
        ...(media.crumbs ? { crumbs: media.crumbs } : {}),
      });
      if (isStale()) return fail(appError('BAD_INPUT', '已取消'));
      if (pageRes.ok) {
        const match = decideSharePageMatch(pageRes.data, media);
        if (match.canPlay && match.index >= 0 && match.index < pageRes.data.videos.length) {
          const pr = await this.runQuarkPlay(
            '一起看子目录选集',
            () => q.playShareFile({
              shareId: pageRes.data.shareId,
              stoken: pageRes.data.stoken,
              passcode: pageRes.data.passcode,
              shareTitle: pageRes.data.shareTitle,
              author: pageRes.data.author,
              pdirFid: pageRes.data.pdirFid,
              crumbs: pageRes.data.crumbs,
              folders: pageRes.data.folders,
              videos: pageRes.data.videos,
              index: match.index,
              titleHint: media.title,
            }),
            media.title,
            { intent: 'episode_switch' },
          );
          if (pr.ok) return pr;
        }
      }
    }

    /* 4. 完整分享解析兜底 */
    const rawText = media.passcode
      ? `https://pan.quark.cn/s/${media.shareId}?pwd=${encodeURIComponent(media.passcode)}`
      : `https://pan.quark.cn/s/${media.shareId}`;
    const fallback = await this.runQuarkPlay(
      '一起看分享兜底',
      () => q.playShare(rawText, {
        fast: false,
        ...(typeof media.episodeIndex === 'number' ? { episodeIndex: media.episodeIndex } : {}),
        ...(media.episodeFid ? { episodeFid: media.episodeFid } : {}),
        ...(media.episodeName ? { episodeName: media.episodeName } : {}),
      }),
      media.title,
      { intent: 'share_play' },
    );
    if (fallback.ok) return fallback;

    /* 5. 若分享是本机临时建的（夸克不允许转存自己的分享），最后再兜底直连 driveFid */
    if (media.driveFid) {
      return this.tryRemoteOwnDriveDirect({
        driveFid: media.driveFid,
        ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
        title: media.title,
        ...(media.episodeName ? { episodeName: media.episodeName } : {}),
      });
    }
    return fallback;
  }
}
