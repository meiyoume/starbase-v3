/**
 * **一起看（Watch Party）全局事件订阅与跨端自动同步 Hook**（v4.5.0）。
 *
 * 职责：
 *  1. 订阅主进程推送的 `evt:watchParty` 与 `evt:watchPartyEvent`，保持 Store 实时一致；
 *  2. 收到对方切换夸克剧集（含子文件夹与精确集数）或央视/卫视直播频道时，
 *     自动打开同一部片 / 同一集 / 同一频道，并在起播就绪后精准对齐双方进度与暂停态；
 *  3. 收到对方的暂停/播放/跳转/倍速/入房/轻聊消息时弹出轻盈提示。
 */
import { useEffect, useRef } from 'react';
import type { ShareBrowsePage } from '../../shared/ipc-contract';
import type { WatchPartyRemoteEvent } from '../../shared/watch-party';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';
import { uiActions } from '../store/ui-store';
import { playbackActions, type PlayOrigin } from '../store/playback-store';
import { watchPartyActions } from '../store/watch-party-store';

export interface WatchPartySyncDeps {
  readonly playBrowsedEpisode: (opts: {
    readonly page: ShareBrowsePage;
    readonly index: number;
    readonly mediaTitle?: string;
    readonly origin?: PlayOrigin;
  }) => Promise<void>;
}

export function useWatchPartySync(deps: WatchPartySyncDeps): void {
  const playBrowsedRef = useRef(deps.playBrowsedEpisode);
  playBrowsedRef.current = deps.playBrowsedEpisode;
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

    const handleRemoteMedia = async (ev: WatchPartyRemoteEvent): Promise<void> => {
      const media = ev.media;
      if (!media) return;
      const mySeq = ++syncSeqRef.current;

      if (media.kind === 'local') {
        uiActions.pushToast(
          `💕 ${ev.actorNick || '对方'} 正在播本地视频「${media.title}」，打开同一部本地片后即可同步暂停与进度`,
          'info',
        );
        return;
      }

      if (media.kind === 'live') {
        uiActions.pushToast(ev.message || `💕 ${ev.actorNick || '对方'} 切换到了 ${media.title}`);
        uiActions.setNav('live');
        try {
          const r = await b.invoke('live:playChannel', media.channelId);
          if (!alive || mySeq !== syncSeqRef.current) return;
          if (r.ok) {
            playbackActions.setLiveMeta(r.data);
          } else {
            uiActions.pushToast(`同步切台失败：${r.error.message}`, 'error');
          }
        } catch (e) {
          if (alive && mySeq === syncSeqRef.current) {
            uiActions.pushToast(`同步切台失败：${formatErrorMessage(e)}`, 'error');
          }
        }
        return;
      }

      if (media.kind === 'quark-share') {
        uiActions.pushToast(ev.message || `💕 正在同步打开《${media.title}》…`);
        try {
          const br = await b.invoke('quark:browseShare', {
            shareId: media.shareId,
            passcode: media.passcode,
            pdirFid: media.pdirFid || '0',
            ...(media.crumbs && media.crumbs.length > 0 ? { crumbs: media.crumbs } : {}),
            noAutoUnwrap: true,
          });
          if (!alive || mySeq !== syncSeqRef.current) return;
          if (!br.ok) {
            if (br.error.code === 'AUTH') {
              uiActions.pushToast('对方正在播夸克片源，请先扫码登录夸克网盘', 'error', {
                label: '立即扫码登录',
                kind: 'quark-login',
              });
            } else {
              uiActions.pushToast(`同步打开《${media.title}》失败：${br.error.message}`, 'error');
            }
            return;
          }
          const page = br.data;
          if (!page.videos.length) {
            uiActions.pushToast(`同步打开《${media.title}》失败：该目录下没有可播放的视频`, 'error');
            return;
          }
          let idx = -1;
          if (media.episodeFid) {
            idx = page.videos.findIndex((v) => v.fid === media.episodeFid);
          }
          if (idx < 0) {
            idx = Math.max(0, Math.min(page.videos.length - 1, Number(media.episodeIndex) || 0));
          }
          await playBrowsedRef.current({
            page,
            index: idx,
            mediaTitle: media.title,
            origin: 'discover',
          });
          if (!alive || mySeq !== syncSeqRef.current) return;
          void b.invoke('party:syncAfterMediaReady').catch(() => { /* */ });
          window.setTimeout(() => {
            if (alive && mySeq === syncSeqRef.current) {
              void b.invoke('party:syncAfterMediaReady').catch(() => { /* */ });
            }
          }, 950);
        } catch (e) {
          if (alive && mySeq === syncSeqRef.current) {
            uiActions.pushToast(`同步打开《${media.title}》失败：${formatErrorMessage(e)}`, 'error');
          }
        }
      }
    };

    const offEvent = b.on('evt:watchPartyEvent', (ev) => {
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
      try { offState(); } catch { /* */ }
      try { offEvent(); } catch { /* */ }
    };
  }, []);
}
