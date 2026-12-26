/**
 * **一起看（Watch Party）全局事件订阅与跨端自动同步 Hook**（v4.5.1）。
 *
 * 职责：
 *  1. 订阅主进程推送的 `evt:watchParty` 与 `evt:watchPartyEvent`，保持 Store 实时一致；
 *  2. 收到对方切换夸克剧集（含外壳文件夹穿透、深层子文件夹如 `001-176` 及 `继续观看` 回退完整解析）
 *     或央视/卫视直播频道时，自动收起「一起看」弹窗（释放 Airspace 视频层）并拉起同一集/同一频道；
 *  3. 起播完成后通知主进程挂起首帧对齐（`party:syncAfterMediaReady`），首帧就绪瞬间精准落到对方时间戳；
 *  4. 注册手动「同步播放 / 对齐进度」触发器，弹窗内一键即可拉起房间正在播放的内容。
 */
import { useEffect, useRef } from 'react';
import type { ShareBrowsePage } from '../../shared/ipc-contract';
import { decideSharePageMatch } from '../../shared/share-sync-match';
import {
  isSameWatchPartyMedia,
  normalizeEpisodeFileName,
  normalizeLiveChannelKey,
  type WatchPartyMedia,
  type WatchPartyRemoteEvent,
} from '../../shared/watch-party';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';
import type { QuarkPlayedPayload } from './use-playback-actions';
import { uiActions, uiStore } from '../store/ui-store';
import { playbackActions, playbackStore, type PlayOrigin } from '../store/playback-store';
import { watchPartyActions, watchPartyStore } from '../store/watch-party-store';

export interface WatchPartySyncDeps {
  readonly playBrowsedEpisode: (opts: {
    readonly page: ShareBrowsePage;
    readonly index: number;
    readonly mediaTitle?: string;
    readonly origin?: PlayOrigin;
  }) => Promise<boolean>;
  readonly onQuarkPlayed: (r: QuarkPlayedPayload) => void;
}

export function useWatchPartySync(deps: WatchPartySyncDeps): void {
  const playBrowsedRef = useRef(deps.playBrowsedEpisode);
  playBrowsedRef.current = deps.playBrowsedEpisode;
  const onQuarkPlayedRef = useRef(deps.onQuarkPlayed);
  onQuarkPlayedRef.current = deps.onQuarkPlayed;
  const syncSeqRef = useRef(0);

  useEffect(() => {
    const b = bridge();
    let alive = true;

    void b.invoke('party:state')
      .then((s) => { if (alive && s) watchPartyActions.setState(s); })
      .catch(() => { /* 主进程未就绪 */ });

    const offState = b.on('evt:watchParty', (s) => {
      if (alive && s) watchPartyActions.setState(s);
    });

    /**
     * v4.6.6：只通知一次「片源已就绪，按房间进度对齐」，由主进程在 mpv 首帧就绪时精准落点；
     * 不再用 800ms / 2200ms 盲目重复强跳，避免打断正常缓冲与二次 seek。
     */
    const armPostStartAlign = (mySeq: number): void => {
      if (!alive || mySeq !== syncSeqRef.current) return;
      void b.invoke('party:syncAfterMediaReady').catch(() => { /* */ });
    };

    const tryPlayOwnDriveDirect = async (opts: {
      readonly driveFid: string;
      readonly drivePdirFid?: string;
      readonly title: string;
      readonly episodeName?: string;
      readonly syncShareMeta?: { readonly shareId: string; readonly passcode: string; readonly ownerTag?: string };
      readonly mySeq: number;
    }): Promise<'ok' | 'auth' | 'cancelled' | 'failed'> => {
      /** v4.6.14：同网盘目录 0ms 原地热切集 —— 目标集已在当前选集列表中直接 selectEpisode */
      const curPb = playbackStore.getState();
      if (curPb.playing && !curPb.shareBrowse && curPb.episodes.length > 0) {
        const localIdx = curPb.episodes.findIndex((e) => e.fid === opts.driveFid);
        if (localIdx >= 0) {
          const epSeq = playbackActions.bumpEpSwitchSeq();
          playbackActions.setEpisodeState({ epPending: localIdx });
          const sr = await b.invoke('quark:selectEpisode', localIdx);
          if (!alive || opts.mySeq !== syncSeqRef.current || epSeq !== playbackActions.currentEpSwitchSeq()) {
            playbackActions.setEpisodeState({ epPending: null });
            return 'cancelled';
          }
          playbackActions.setEpisodeState({ epPending: null });
          if (sr.ok) {
            uiActions.setNav('quark');
            onQuarkPlayedRef.current({
              title: opts.title || sr.data.title,
              episodes: sr.data.episodes,
              index: sr.data.index,
              total: sr.data.total,
              browseContext: null,
            });
            armPostStartAlign(opts.mySeq);
            return 'ok';
          }
        }
      }
      uiActions.setNav('quark');
      const playSeq = playbackActions.enterPending(opts.title || opts.episodeName || '夸克网盘视频', 'discover');
      const r = await b.invoke('quark:playFile', {
        fid: opts.driveFid,
        ...(opts.drivePdirFid ? { pdirFid: opts.drivePdirFid } : {}),
        ...(opts.title ? { dirName: opts.title } : {}),
        ...(opts.episodeName ? { fileName: opts.episodeName } : {}),
        ...(opts.syncShareMeta ? { syncShareMeta: opts.syncShareMeta } : {}),
      });
      if (!alive || opts.mySeq !== syncSeqRef.current || playSeq !== playbackActions.currentPlaySession()) {
        return 'cancelled';
      }
      if (!r.ok) {
        playbackActions.clearPlaybackUi();
        if (r.error.code === 'AUTH') {
          void b.invoke('party:abortPendingSync', 'playFile 需登录夸克').catch(() => { /* */ });
          uiActions.pushToast('对方正在播夸克片源，请先扫码登录夸克网盘', 'error', {
            label: '立即扫码登录',
            kind: 'quark-login',
          });
          return 'auth';
        }
        return 'failed';
      }
      playbackActions.settlePending();
      onQuarkPlayedRef.current({
        title: opts.title || r.data.title,
        episodes: r.data.episodes,
        index: r.data.index,
        total: r.data.total,
        browseContext: null,
      });
      armPostStartAlign(opts.mySeq);
      return 'ok';
    };

    const syncQuarkDrive = async (
      media: Extract<WatchPartyMedia, { readonly kind: 'quark-drive' }>,
      mySeq: number,
      bannerMsg: string,
    ): Promise<void> => {
      watchPartyActions.close();
      uiActions.pushToast(bannerMsg || `💕 正在同步打开网盘视频《${media.title}》…`);
      try {
        const res = await tryPlayOwnDriveDirect({
          driveFid: media.driveFid,
          ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
          title: media.title,
          ...(media.episodeName ? { episodeName: media.episodeName } : {}),
          mySeq,
        });
        if (res === 'ok' || res === 'auth' || res === 'cancelled') return;
        void b.invoke('party:abortPendingSync', '网盘视频无法跨账号直连').catch(() => { /* */ });
        const reason = media.shareError
          ? `（${media.shareError}）`
          : '，该文件受夸克分享限制，请改用搜盘分享链接或登录同一夸克账号';
        uiActions.pushToast(`无法拉起对方网盘视频《${media.title}》${reason}`, 'error');
      } catch (e) {
        if (alive && mySeq === syncSeqRef.current) {
          void b.invoke('party:abortPendingSync', '同步网盘视频异常').catch(() => { /* */ });
          uiActions.pushToast(`同步打开《${media.title}》失败：${formatErrorMessage(e)}`, 'error');
        }
      }
    };

    const syncQuarkShare = async (
      media: Extract<WatchPartyMedia, { readonly kind: 'quark-share' }>,
      mySeq: number,
      bannerMsg: string,
    ): Promise<void> => {
      /** 立刻关闭「一起看」弹窗，避免 Airspace 规则藏住即将出画的 mpv 窗口 */
      watchPartyActions.close();
      uiActions.pushToast(bannerMsg || `💕 正在同步打开《${media.title}》…`);

      /** v4.6.14：若对方播的是「我的网盘」且双方为同一夸克账号，优先 0 转存直连原文件秒开 */
      if (media.driveFid && media.ownerTag) {
        const myTag = await b.invoke('quark:ownerTag').catch(() => '');
        if (!alive || mySeq !== syncSeqRef.current) return;
        if (myTag && myTag === media.ownerTag) {
          const directRes = await tryPlayOwnDriveDirect({
            driveFid: media.driveFid,
            ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
            title: media.title,
            ...(media.episodeName ? { episodeName: media.episodeName } : {}),
            syncShareMeta: { shareId: media.shareId, passcode: media.passcode, ownerTag: media.ownerTag },
            mySeq,
          });
          if (directRes === 'ok' || directRes === 'auth' || directRes === 'cancelled') return;
          /* 直连失败（如文件已删/误判同昵称），无缝落回下方标准分享转存链路 */
        }
      }

      const explicitSubdir = Boolean(media.pdirFid && media.pdirFid !== '0');
      const tryBrowse = async (useSubdir: boolean, force = false): Promise<ShareBrowsePage | 'auth' | null> => {
        const br = await b.invoke('quark:browseShare', {
          shareId: media.shareId,
          passcode: media.passcode,
          pdirFid: useSubdir ? (media.pdirFid || '0') : '0',
          ...(useSubdir && media.crumbs && media.crumbs.length > 0 ? { crumbs: media.crumbs } : {}),
          ...(useSubdir ? { noAutoUnwrap: true } : {}),
          ...(force ? { force: true } : {}),
        });
        if (!alive || mySeq !== syncSeqRef.current) return null;
        if (!br.ok) {
          if (br.error.code === 'AUTH') {
            void b.invoke('party:abortPendingSync', 'browse 需登录夸克').catch(() => { /* */ });
            uiActions.pushToast('对方正在播夸克片源，请先扫码登录夸克网盘', 'error', {
              label: '立即扫码登录',
              kind: 'quark-login',
            });
            return 'auth';
          }
          /* 不在这里过早 abortPendingSync —— 下面还有根目录 browse 和 quark:playShare 兜底 */
          return null;
        }
        return br.data;
      };

      const runOnce = async (forceRefresh = false): Promise<'ok' | 'auth' | 'cancelled' | 'retryable' | 'self_share'> => {
        /** 0) v4.6.13 同目录 0ms 零网络快切：当前已在播同一分享的同一目录且列表命中目标集时，直接 selectEpisode；重试时跳过快切直刷目录 */
        const curPb = playbackStore.getState();
        const curBrowse = curPb.shareBrowse;
        const sameShareDir = Boolean(
          !forceRefresh
          && curPb.playing
          && curBrowse
          && curBrowse.shareId === media.shareId
          && curPb.episodes.length > 0
          && (!explicitSubdir || curBrowse.pdirFid === media.pdirFid),
        );
        if (sameShareDir) {
          const wantFid = String(media.episodeFid || '').trim();
          const wantNorm = normalizeEpisodeFileName(String(media.episodeName || ''));
          let localIdx = -1;
          if (wantFid) localIdx = curPb.episodes.findIndex((e) => e.fid === wantFid);
          if (localIdx < 0 && wantNorm) {
            localIdx = curPb.episodes.findIndex((e) => normalizeEpisodeFileName(e.name) === wantNorm);
          }
          if (localIdx >= 0) {
            const epSeq = playbackActions.bumpEpSwitchSeq();
            playbackActions.setEpisodeState({ epPending: localIdx });
            const sr = await b.invoke('quark:selectEpisode', localIdx);
            if (!alive || mySeq !== syncSeqRef.current || epSeq !== playbackActions.currentEpSwitchSeq()) {
              playbackActions.setEpisodeState({ epPending: null });
              return 'cancelled';
            }
            playbackActions.setEpisodeState({ epPending: null });
            if (sr.ok) {
              onQuarkPlayedRef.current({
                title: media.title || sr.data.title,
                episodes: sr.data.episodes,
                index: sr.data.index,
                total: sr.data.total,
                browseContext: sr.data.browseContext ?? curBrowse,
              });
              armPostStartAlign(mySeq);
              return 'ok';
            }
            /* 若直切失败（如令牌已换新或目录变更），自动落回下方 browse + playShare 完整链路 */
          }
        }

        /** 1) 先走精确子目录或自动穿透外壳目录的快路（~300ms） */
        let page = await tryBrowse(explicitSubdir, forceRefresh);
        if (page === 'auth') return 'auth';
        if (!alive || mySeq !== syncSeqRef.current) return 'cancelled';
        if (explicitSubdir && (!page || page.videos.length === 0)) {
          page = await tryBrowse(false, forceRefresh);
          if (page === 'auth') return 'auth';
          if (!alive || mySeq !== syncSeqRef.current) return 'cancelled';
        }

        const match = page ? decideSharePageMatch(page, media) : null;
        if (page && match?.canPlay) {
          const started = await playBrowsedRef.current({
            page,
            index: match.index,
            mediaTitle: media.title,
            origin: 'discover',
          });
          if (!alive || mySeq !== syncSeqRef.current) return 'cancelled';
          if (!started) return 'retryable';
          armPostStartAlign(mySeq);
          return 'ok';
        }

        /**
         * 2) 兜底完整分享解析（对方从「继续观看」起播、目标集藏在 `001-176` 等多层子文件夹中时）：
         *    直接走 `quark:playShare` 带 `episodeFid` + `episodeIndex` 全目录精准定位同一集！
         */
        const rawText = media.passcode
          ? `https://pan.quark.cn/s/${media.shareId} 提取码：${media.passcode}`
          : `https://pan.quark.cn/s/${media.shareId}`;
        uiActions.setNav('quark');
        const playSeq = playbackActions.enterPending(media.title, 'discover');
        const r = await b.invoke('quark:playShare', {
          rawText,
          fast: false,
          titleHint: media.title,
          episodeIndex: Math.max(0, Number(media.episodeIndex) || 0),
          ...(media.episodeFid ? { episodeFid: media.episodeFid } : {}),
          ...(media.episodeName ? { episodeName: media.episodeName } : {}),
        });
        if (!alive || mySeq !== syncSeqRef.current || playSeq !== playbackActions.currentPlaySession()) return 'cancelled';
        if (!r.ok) {
          playbackActions.clearPlaybackUi();
          if (r.error.code === 'AUTH') {
            void b.invoke('party:abortPendingSync', `playShare 失败 ${r.error.code}`).catch(() => { /* */ });
            uiActions.pushToast('对方正在播夸克片源，请先扫码登录夸克网盘', 'error', {
              label: '立即扫码登录',
              kind: 'quark-login',
            });
            return 'auth';
          }
          if (r.error.code === 'RATE_LIMIT') {
            void b.invoke('party:abortPendingSync', 'playShare 限流').catch(() => { /* */ });
            uiActions.pushToast(`同步打开《${media.title}》失败：${r.error.message}`, 'error');
            return 'auth';
          }
          if (/41017|禁止转存自己|转存自己的分享/.test(String(r.error.message || ''))) {
            return 'self_share';
          }
          return 'retryable';
        }
        playbackActions.settlePending();
        onQuarkPlayedRef.current({
          title: media.title || r.data.title,
          episodes: r.data.episodes,
          index: r.data.index,
          total: r.data.total,
          browseContext: r.data.browseContext ?? null,
        });
        armPostStartAlign(mySeq);
        return 'ok';
      };

      try {
        let outcome = await runOnce(false);
        if (outcome === 'retryable' && alive && mySeq === syncSeqRef.current) {
          /* 瞬时转存/网络抖动自动重试 1 次（v4.6.16 强制刷新 stoken 与目录缓存，跳过陈旧快切） */
          await new Promise<void>((res) => setTimeout(res, 800));
          if (!alive || mySeq !== syncSeqRef.current) return;
          outcome = await runOnce(true);
        }
        if ((outcome === 'retryable' || outcome === 'self_share') && alive && mySeq === syncSeqRef.current && media.driveFid) {
          /* 兜底：若夸克拒绝转存自己刚生成的临时分享（同账号但 ownerTag 未命中），立即短路直连原文件 */
          const directFallback = await tryPlayOwnDriveDirect({
            driveFid: media.driveFid,
            ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
            title: media.title,
            ...(media.episodeName ? { episodeName: media.episodeName } : {}),
            syncShareMeta: { shareId: media.shareId, passcode: media.passcode, ...(media.ownerTag ? { ownerTag: media.ownerTag } : {}) },
            mySeq,
          });
          if (directFallback === 'ok' || directFallback === 'auth' || directFallback === 'cancelled') return;
        }
        if ((outcome === 'retryable' || outcome === 'self_share') && alive && mySeq === syncSeqRef.current) {
          void b.invoke('party:abortPendingSync', '同步拉片重试仍失败').catch(() => { /* */ });
          uiActions.pushToast(`同步打开《${media.title}》失败，请稍后重试或手动选集`, 'error');
        }
      } catch (e) {
        if (alive && mySeq === syncSeqRef.current) {
          void b.invoke('party:abortPendingSync', '同步拉片异常').catch(() => { /* */ });
          uiActions.pushToast(`同步打开《${media.title}》失败：${formatErrorMessage(e)}`, 'error');
        }
      }
    };

    const handleRemoteMedia = async (ev: {
      readonly actorNick: string;
      readonly message: string;
      readonly media?: WatchPartyMedia;
    }): Promise<void> => {
      const media = ev.media;
      if (!media) return;
      const mySeq = ++syncSeqRef.current;

      if (media.kind === 'local') {
        /* v4.6.6：local 片源无需等片源，立刻解掉主进程等待态，避免永久「正在切换剧集」 */
        void b.invoke('party:abortPendingSync', '对方为本地球源').catch(() => { /* */ });
        uiActions.pushToast(
          `💕 ${ev.actorNick || '对方'} 正在播本地/私人网盘视频「${media.title}」，你打开同一部片后即可同步暂停与进度`,
          'info',
        );
        return;
      }

      if (media.kind === 'live') {
        watchPartyActions.close();
        uiActions.pushToast(ev.message || `💕 ${ev.actorNick || '对方'} 切换到了 ${media.title}`);
        /**
         * v4.6.6 / v5.0.4：切台前清掉点播壳；仅当确实在播点播时才静默停 mpv，绝不误发 presence:idle 踢掉直播同步态。
         */
        const wasPlayingVod = playbackStore.getState().playing;
        playbackActions.clearPlaybackUi();
        if (wasPlayingVod) {
          await b.invoke('mpv:stop', { silentWatchParty: true }).catch(() => { /* 未在播点播时忽略 */ });
        }
        if (!alive || mySeq !== syncSeqRef.current) return;
        uiActions.setNav('live');
        /* v4.6.17：等待 LivePage 渲染并向主进程上报舞台 videoRect，杜绝 EmbedEngine 因零尺寸矩形黑屏 */
        await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
        if (!alive || mySeq !== syncSeqRef.current) return;
        try {
          /** 跨端匹配电视台：先按精确 channelId，未命中（如安卓稳定 hash ID ↔ 电脑 `cctv:cctv1`）则按规范化台名/ID 匹配 */
          let targetId = media.channelId;
          let matchedInCatalog = false;
          let catalogLoaded = false;
          try {
            const catalog = await b.invoke('live:catalog');
            if (!alive || mySeq !== syncSeqRef.current) return;
            if (Array.isArray(catalog) && catalog.length > 0) {
              catalogLoaded = true;
              const exact = catalog.find((c) => c.id === media.channelId);
              if (exact) {
                targetId = exact.id;
                matchedInCatalog = true;
              } else {
                const wantKeys = [media.title, media.channelId]
                  .map((x) => normalizeLiveChannelKey(x || ''))
                  .filter(Boolean);
                const byName = wantKeys.length > 0
                  ? catalog.find((c) => {
                    const nk = normalizeLiveChannelKey(c.name);
                    const ik = normalizeLiveChannelKey(c.id);
                    return wantKeys.some((k) => k === nk || k === ik);
                  })
                  : undefined;
                if (byName) {
                  targetId = byName.id;
                  matchedInCatalog = true;
                }
              }
            }
          } catch { /* catalog 失败时仍直接尝试 channelId */ }
          if (catalogLoaded && !matchedInCatalog) {
            const chLabel = media.title || media.channelId.replace(/^.*\u0000/, '') || '该频道';
            void b.invoke('party:abortPendingSync', `电脑端暂无频道：${chLabel}`).catch(() => { /* */ });
            uiActions.pushToast(`电脑端暂未添加频道《${chLabel}》直播源，请在直播页添加 m3u 源`, 'info');
            return;
          }
          const r = await b.invoke('live:playChannel', targetId);
          if (!alive || mySeq !== syncSeqRef.current) return;
          if (r.ok) {
            playbackActions.setLiveMeta(r.data);
          } else {
            void b.invoke('party:abortPendingSync', `同步切台失败：${r.error.message}`).catch(() => { /* */ });
            uiActions.pushToast(`同步切台失败：${r.error.message}`, 'error');
          }
        } catch (e) {
          if (alive && mySeq === syncSeqRef.current) {
            void b.invoke('party:abortPendingSync', '同步切台异常').catch(() => { /* */ });
            uiActions.pushToast(`同步切台失败：${formatErrorMessage(e)}`, 'error');
          }
        }
        return;
      }

      if (media.kind === 'quark-drive') {
        await syncQuarkDrive(media, mySeq, ev.message);
        return;
      }

      await syncQuarkShare(media, mySeq, ev.message);
    };

    watchPartyActions.registerSyncRunner(() => {
      const st = watchPartyStore.getState().state;
      if (!st.media) return;
      const localPlaying = playbackStore.getState().playing;
      const curNav = uiStore.getState().nav;
      const curLiveMeta = playbackStore.getState().liveMeta;
      const alreadyLive = st.media.kind === 'live' && curNav === 'live' && !!curLiveMeta && (
        curLiveMeta.channelId === st.media.channelId
        || (normalizeLiveChannelKey(curLiveMeta.channelName || curLiveMeta.channelId) !== ''
          && normalizeLiveChannelKey(curLiveMeta.channelName || curLiveMeta.channelId) === normalizeLiveChannelKey(st.media.title || st.media.channelId))
      );
      const ps = playbackStore.getState();
      const nowEp = ps.episodes[ps.epIndex];
      /*
        v4.6.8：「已在看同一集」改用共享的 [isSameWatchPartyMedia]。
        旧写法只比 fid 与文件名，把不同目录里的同名集（每一季都有的 `第1集.mkv`）
        也判成同一集，于是对端切到另一季的同一集名时被当成回声直接跳过，永远拉不起来。
        本机当前的分享与目录取自 `shareBrowse`（选集栏的上下文）。
      */
      const sameEpisode = (() => {
        if ((st.media.kind !== 'quark-share' && st.media.kind !== 'quark-drive') || !localPlaying || curNav !== 'quark' || !nowEp) return false;
        if (st.media.kind === 'quark-drive') {
          return nowEp.fid === st.media.driveFid;
        }
        if (st.media.driveFid && nowEp.fid === st.media.driveFid) return true;
        const ctx = ps.shareBrowse;
        const activeShareId = ctx?.shareId || ps.activeShareId;
        /* v5.0.3：当前无分享上下文（播自己网盘/拍平分享）时绝不能拿对方 st.media.shareId 冒充本机 shareId 误判为同一集 */
        if (!activeShareId) return false;
        if (activeShareId !== st.media.shareId) return false;
        const mine: WatchPartyMedia = {
          kind: 'quark-share',
          title: ps.title || '',
          shareId: activeShareId,
          passcode: ctx?.passcode || '',
          episodeIndex: ps.epIndex,
          ...(nowEp.fid ? { episodeFid: nowEp.fid } : {}),
          ...(nowEp.name ? { episodeName: nowEp.name } : {}),
          ...(ctx?.pdirFid && ctx.pdirFid !== '0' ? { pdirFid: ctx.pdirFid } : {}),
        };
        return isSameWatchPartyMedia(st.media, mine);
      })();
      const alreadyVod = st.media.kind !== 'live' && st.media.kind !== 'quark-share' && st.media.kind !== 'quark-drive' && localPlaying && curNav === 'quark';
      if (alreadyLive || sameEpisode || alreadyVod) {
        watchPartyActions.close();
        void b.invoke('party:syncAfterMediaReady').catch(() => { /* */ });
        uiActions.pushToast('已向房间最新进度对齐');
        return;
      }
      void handleRemoteMedia({
        actorNick: st.playback?.updatedBy || '对方',
        message: `💕 正在同步打开《${st.media.title}》…`,
        media: st.media,
      });
    });

    const offEvent = b.on('evt:watchPartyEvent', (ev: WatchPartyRemoteEvent) => {
      if (!alive || !ev) return;
      if (ev.kind === 'sync-media') {
        void handleRemoteMedia(ev);
        return;
      }
      if (ev.kind === 'chat') {
        const cleanText = ev.message.startsWith(`${ev.actorNick}：`)
          ? ev.message.slice(ev.actorNick.length + 1)
          : ev.message;
        watchPartyActions.appendChat(ev.actorNick || '对方', cleanText, ev.serverTime ?? Date.now());
        uiActions.pushToast(`💬 ${ev.message}`, 'info');
        return;
      }
      if (ev.kind === 'error') {
        uiActions.pushToast(ev.message, 'error');
        return;
      }
      if (ev.message) {
        uiActions.pushToast(ev.message, 'info');
      }
    });

    return () => {
      alive = false;
      watchPartyActions.registerSyncRunner(null);
      try { offState(); } catch { /* */ }
      try { offEvent(); } catch { /* */ }
    };
  }, []);
}
