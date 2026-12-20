/**
 * **全屏 HUD 选集面板的目录状态**（v4.6.6）。
 *
 * 从 `Hud.tsx` 抽出：面板关闭时清缓存、切子目录时拉目录并播第一集。
 * 这样 Hud 主文件只保留一个按钮与一处挂载，不越 720 行守卫。
 */
import { useEffect, useRef, useState } from 'react';
import type { HudSnapshot } from '../../shared/ipc-contract';

interface HudDirBridge {
  browseShare(req: {
    shareId: string; passcode: string; stoken: string; pdirFid: string;
    crumbs?: readonly { readonly fid: string; readonly name: string }[];
    noAutoUnwrap?: boolean;
  }): Promise<{
    ok: boolean;
    data?: { readonly videos: readonly { readonly name: string }[] };
  }>;
  playBrowsedEpisode(index: number): Promise<unknown>;
}

const bridge = (): HudDirBridge => (window as unknown as { hud: HudDirBridge }).hud;

export interface HudEpisodesDir {
  readonly dirVideos: readonly { readonly name: string }[] | null;
  readonly dirLoading: boolean;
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
  const [dirVideos, setDirVideos] = useState<readonly { readonly name: string }[] | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const seqRef = useRef(0);
  const baseRef = useRef(base);
  baseRef.current = base;

  useEffect(() => {
    if (!menuOpen) {
      seqRef.current += 1;
      setDirVideos(null);
      setDirLoading(false);
    }
  }, [menuOpen, title]);

  const switchDir = async (
    pdirFid: string,
    crumbs: readonly { readonly fid: string; readonly name: string }[],
  ): Promise<void> => {
    const b = baseRef.current;
    if (!b) return;
    const seq = ++seqRef.current;
    setDirLoading(true);
    try {
      const r = await bridge().browseShare({
        shareId: b.shareId,
        passcode: b.passcode,
        stoken: b.stoken,
        pdirFid,
        crumbs: crumbs.map((c) => ({ fid: c.fid, name: c.name })),
        noAutoUnwrap: true,
      });
      if (seq !== seqRef.current || !r.ok || !r.data) return;
      setDirVideos(r.data.videos.map((v) => ({ name: v.name })));
      /* 切目录后直接播该目录第一集（与窗口态右侧抽屉一致） */
      await bridge().playBrowsedEpisode(0);
    } finally {
      if (seq === seqRef.current) setDirLoading(false);
    }
  };

  return { dirVideos, dirLoading, switchDir };
}
