/**
 * **全屏 HUD 选集面板的目录浏览状态**（v4.6.15 与窗口态右侧抽屉完全统一）。
 *
 * 点子文件夹或面包屑只浏览目标目录（更新 crumbs / folders / videos），
 * 绝不自作主张直接强播第一集 —— 让用户像窗口态一样自由选定具体集数后再起播。
 */
import { useEffect, useRef, useState } from 'react';
import type { HudSnapshot, ShareBrowsePage } from '../../shared/ipc-contract';

interface HudDirBridge {
  browseShare(req: {
    shareId: string; passcode: string; stoken: string; pdirFid: string;
    folderName?: string;
    crumbs?: readonly { readonly fid: string; readonly name: string }[];
    noAutoUnwrap?: boolean;
  }): Promise<{
    ok: boolean;
    data?: ShareBrowsePage;
    error?: { readonly message?: string };
  }>;
}

const bridge = (): HudDirBridge => (window as unknown as { hud: HudDirBridge }).hud;

export interface HudEpisodesDir {
  /** 当前正在浏览的其他子目录页面（null = 当前正在播放的目录） */
  readonly browsePage: ShareBrowsePage | null;
  /** 兼容保留：其他子目录的视频列表（null = 当前目录） */
  readonly dirVideos: readonly { readonly name: string; readonly fid?: string; readonly subtitleName?: string }[] | null;
  readonly dirLoading: boolean;
  readonly dirError: string;
  readonly switchDir: (
    pdirFid: string,
    crumbs: readonly { readonly fid: string; readonly name: string }[],
  ) => Promise<void>;
}

export function useHudEpisodesDir(
  menuOpen: boolean,
  base: HudSnapshot['shareBrowse'],
  title: string | undefined,
): HudEpisodesDir {
  const [browsePage, setBrowsePage] = useState<ShareBrowsePage | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState('');
  const seqRef = useRef(0);
  const baseRef = useRef(base);
  baseRef.current = base;
  const pageRef = useRef(browsePage);
  pageRef.current = browsePage;

  useEffect(() => {
    if (!menuOpen) {
      seqRef.current += 1;
      setBrowsePage(null);
      setDirLoading(false);
      setDirError('');
    }
  }, [menuOpen]);

  /* 底层剧集/目录切换（如一起看远端切剧）时，即使菜单正开着也要立即清空旧目录浏览态 */
  useEffect(() => {
    seqRef.current += 1;
    setBrowsePage(null);
    setDirLoading(false);
    setDirError('');
  }, [title, base?.shareId, base?.pdirFid]);

  const switchDir = async (
    pdirFid: string,
    crumbs: readonly { readonly fid: string; readonly name: string }[],
  ): Promise<void> => {
    const active = pageRef.current ?? baseRef.current;
    if (!active) return;
    const seq = ++seqRef.current;
    setDirLoading(true);
    setDirError('');
    try {
      const r = await bridge().browseShare({
        shareId: active.shareId,
        passcode: active.passcode,
        stoken: active.stoken,
        pdirFid,
        crumbs: crumbs.map((c) => ({ fid: c.fid, name: c.name })),
        noAutoUnwrap: true,
      });
      if (seq !== seqRef.current) return;
      if (!r.ok || !r.data) {
        setDirError(r.error?.message || '目录读取失败，请重试');
        return;
      }
      if (baseRef.current && r.data.pdirFid === baseRef.current.pdirFid) {
        setBrowsePage(null);
      } else {
        setBrowsePage(r.data);
      }
    } catch (e) {
      if (seq === seqRef.current) {
        setDirError(e instanceof Error ? e.message : '目录读取失败');
      }
    } finally {
      if (seq === seqRef.current) setDirLoading(false);
    }
  };

  return {
    browsePage,
    dirVideos: browsePage ? browsePage.videos : null,
    dirLoading,
    dirError,
    switchDir,
  };
}
