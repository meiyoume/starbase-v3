/**
 * v4.6.8 定向回归：一起看「拉不起来 / 拉错集」在电脑端的同源修复。
 *
 * 安卓端 v4.1.10 修了三件事（快路/早退按 episodeIndex 误命中、历史把原始文件名
 * 抹成集标签、拉起状态永久锁死），电脑端作为**接收方**有同一条故障链：
 *
 *  ① `syncQuarkShare` 的快路在「当前目录没有子文件夹」时，不管有没有匹配上目标集，
 *     都直接拿 `episodeIndex` 兜底开播 —— 目标集在别的目录时就播成了另一部剧；
 *  ② 只按 `episodeName` 归一化匹配，对方（v4.1.9 存量记录）推来裸集标签 `第 19 集`
 *     时永远匹配不上；
 *  ③ `isSameWatchPartyMedia` 不比较 `pdirFid`，不同目录里的同名集会被当成同一集，
 *     于是「已经在看同一集」的判断提前命中，拉起被跳过。
 */
import { describe, expect, it } from 'vitest';
import { isSameWatchPartyMedia, type WatchPartyMedia } from '../src/shared/watch-party';
import {
  bareEpisodeNumber,
  decideSharePageMatch,
  isBareEpisodeLabel,
  shareMediaKey,
} from '../src/shared/share-sync-match';

type ShareMedia = Extract<WatchPartyMedia, { readonly kind: 'quark-share' }>;
type PageLike = Parameters<typeof decideSharePageMatch>[0];

function video(fid: string, name: string) {
  return { fid, name, sizeBytes: 0, pdirFid: '' };
}

function page(videos: ReturnType<typeof video>[], folders: { fid: string; name: string }[] = [], pdirFid = '0'): PageLike {
  return { pdirFid, folders, videos };
}

function media(p: Partial<ShareMedia> = {}): ShareMedia {
  return {
    kind: 'quark-share',
    title: '目标剧',
    shareId: 'abcd1234',
    passcode: '',
    episodeIndex: 0,
    ...p,
  };
}

describe('① 电脑端快路：禁止在没命中目标集时按 episodeIndex 兜底', () => {
  it('目录里没有目标集、且下面还有子目录时，不能直接开播（要继续往子目录找）', () => {
    /* 根目录只有外壳文件夹；对方要的是「Season 2」的第 5 集，episodeIndex=4 */
    const d = decideSharePageMatch(
      page([], [{ fid: 'dir-s1', name: 'Season 1' }, { fid: 'dir-s2', name: 'Season 2' }]),
      media({ episodeName: '目标剧.S02E05.mkv', episodeIndex: 4 }),
    );
    expect(d.exact).toBe(false);
    expect(d.canPlay).toBe(false);
  });

  it('当前目录有视频但都不是目标集、且还有子目录 → 不能按序号顶替', () => {
    const videos = [1, 2, 3, 4, 5, 6].map((i) => video(`a-${i}`, `无关剧.第${i}集.mkv`));
    const d = decideSharePageMatch(
      page(videos, [{ fid: 'dir-b', name: 'Season 2' }]),
      media({ episodeName: '目标剧.第5集.mkv', episodeFid: 'b-5', episodeIndex: 4 }),
    );
    expect(d.exact).toBe(false);
    expect(d.canPlay).toBe(false);
    expect(d.index).toBe(-1);
  });

  it('精确命中 fid 时直接可播', () => {
    const videos = [1, 2, 3].map((i) => video(`a-${i}`, `目标剧.第${i}集.mkv`));
    const d = decideSharePageMatch(page(videos), media({ episodeFid: 'a-2', episodeName: '', episodeIndex: 9 }));
    expect(d.exact).toBe(true);
    expect(d.canPlay).toBe(true);
    expect(d.index).toBe(1);
  });

  it('目录已是叶子（没有子目录）时才允许按 episodeIndex 兜底', () => {
    const videos = [1, 2, 3].map((i) => video(`a-${i}`, `目标剧.第${i}集.mkv`));
    const d = decideSharePageMatch(page(videos), media({ episodeName: '', episodeIndex: 2 }));
    expect(d.exact).toBe(false);
    expect(d.canPlay).toBe(true);
    expect(d.index).toBe(2);
  });

  it('episodeIndex 越界时夹到最后一集，而不是变成 -1', () => {
    const videos = [1, 2].map((i) => video(`a-${i}`, `目标剧.第${i}集.mkv`));
    const d = decideSharePageMatch(page(videos), media({ episodeName: '', episodeIndex: 99 }));
    expect(d.canPlay).toBe(true);
    expect(d.index).toBe(1);
  });

  it('既没有 fid 也没有文件名、且还有子目录 → 不能确认在哪个目录，交给完整解析', () => {
    const d = decideSharePageMatch(
      page([video('a-1', '第1集.mkv')], [{ fid: 'dir-b', name: 'Season 2' }]),
      media({ episodeName: '', episodeIndex: 0 }),
    );
    expect(d.canPlay).toBe(false);
  });
});

describe('② 裸集标签（v4.1.9 存量记录）也要能匹配', () => {
  it('识别裸集标签，不把真实文件名误判成标签', () => {
    expect(isBareEpisodeLabel('第 19 集')).toBe(true);
    expect(isBareEpisodeLabel('第19集')).toBe(true);
    expect(isBareEpisodeLabel('S02 · 第 5 集')).toBe(true);
    expect(isBareEpisodeLabel('EP05')).toBe(true);
    expect(isBareEpisodeLabel('庆余年.第19集.1080p.mkv')).toBe(false);
    expect(isBareEpisodeLabel('庆余年 第二季')).toBe(false);
    expect(isBareEpisodeLabel('')).toBe(false);
  });

  it('从标签和文件名里解析集号', () => {
    expect(bareEpisodeNumber('第 19 集')).toBe(19);
    expect(bareEpisodeNumber('S02 · 第 5 集')).toBe(5);
    expect(bareEpisodeNumber('目标剧.第19集.1080p.mkv')).toBe(19);
    expect(bareEpisodeNumber('目标剧.S02E05.1080p.mkv')).toBe(5);
    expect(bareEpisodeNumber('庆余年')).toBe(-1);
    expect(bareEpisodeNumber('1080p')).toBe(-1);
  });

  it('对方推来「第 5 集」时，按集号命中目录里的第 5 集', () => {
    const videos = [1, 2, 3, 4, 5, 6].map((i) => video(`a-${i}`, `目标剧.第${i}集.mkv`));
    const d = decideSharePageMatch(page(videos), media({ episodeName: '第 5 集', episodeIndex: 0 }));
    expect(d.exact).toBe(true);
    expect(d.index).toBe(4);
  });

  it('集号在目录里不存在时不算命中（不能回落到 episodeIndex）', () => {
    const videos = [1, 2, 3].map((i) => video(`a-${i}`, `目标剧.第${i}集.mkv`));
    const d = decideSharePageMatch(page(videos), media({ episodeName: '第 9 集', episodeIndex: 1 }));
    expect(d.exact).toBe(false);
    /* 叶子目录仍允许按序号兜底，但必须是因为「叶子」而不是「匹配上了」 */
    expect(d.canPlay).toBe(true);
    expect(d.index).toBe(1);
  });

  it('同一目录里集号重复时以 fid 为准，不被集号抢走', () => {
    const videos = [video('a-1', '目标剧.第5集.mkv'), video('a-2', '目标剧.第5集(修正).mkv')];
    const d = decideSharePageMatch(page(videos), media({ episodeFid: 'a-2', episodeName: '第 5 集' }));
    expect(d.index).toBe(1);
  });
});

describe('③ 同一集判定要带目录', () => {
  const base = media({ episodeName: '目标剧.第1集.mkv', pdirFid: 'dir-s1', episodeIndex: 0 });

  it('不同目录里的同名集不是同一集', () => {
    const other = media({ episodeName: '目标剧.第1集.mkv', pdirFid: 'dir-s2', episodeIndex: 0 });
    expect(isSameWatchPartyMedia(base, other)).toBe(false);
  });

  it('同目录同名集仍是同一集', () => {
    const same = media({ episodeName: '目标剧.第1集.mkv', pdirFid: 'dir-s1', episodeIndex: 0 });
    expect(isSameWatchPartyMedia(base, same)).toBe(true);
  });

  it('fid 相同就是同一集（fid 已全局唯一，不受目录字段缺失影响）', () => {
    const a = media({ episodeFid: 'f1', pdirFid: 'dir-s1' });
    const b = media({ episodeFid: 'f1', pdirFid: 'dir-s2' });
    expect(isSameWatchPartyMedia(a, b)).toBe(true);
  });

  it('一方没带目录字段时保持旧行为（兼容只发文件名的旧端）', () => {
    const noDir = media({ episodeName: '目标剧.第1集.mkv', episodeIndex: 0 });
    delete (noDir as { pdirFid?: string }).pdirFid;
    expect(isSameWatchPartyMedia(media({ episodeName: '目标剧.第1集.mkv', episodeIndex: 0 }), noDir)).toBe(true);
  });
});

describe('④ 去重键与安卓端对齐', () => {
  it('同一集键相同，不同目录同名集键不同', () => {
    const a = shareMediaKey(media({ shareId: 'abcd1234', episodeName: '目标剧.第1集.mkv', pdirFid: 'dir-s1' }));
    const b = shareMediaKey(media({ shareId: 'abcd1234', episodeName: '目标剧.第1集.mkv', pdirFid: 'dir-s2' }));
    const c = shareMediaKey(media({ shareId: 'abcd1234', episodeName: '目标剧.第1集.mkv', pdirFid: 'dir-s1' }));
    expect(a).not.toBe(b);
    expect(a).toBe(c);
  });

  it('带 fid 时键以 fid 为准', () => {
    const a = shareMediaKey(media({ episodeFid: 'f9', episodeName: 'x.mkv', pdirFid: 'dir-s1' }));
    const b = shareMediaKey(media({ episodeFid: 'f9', episodeName: 'y.mkv', pdirFid: 'dir-s2' }));
    expect(a).toBe(b);
  });
});

describe('⑤ 拉起状态机：失败后必须复位（源码断言）', () => {
  const src = (p: string): string => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('node:fs').readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  };

  it('quark:playShare 的 fid/文件名/裸集号匹配优先于序号，且序号只在完整解析后使用', () => {
    const s = src('src/main/quark/service.ts');
    const at = s.indexOf('async playShare(');
    expect(at).toBeGreaterThan(-1);
    const body = s.slice(at, at + 3800);
    expect(body).toContain("const wantFid = String(opts.episodeFid || '').trim();");
    expect(body).toContain('episodes.findIndex((e) => e.fid === wantFid)');
    expect(body).toContain('matchEpisodeIdx(res.data.episodes)');
    expect(body).toContain('this.currentBrowseContext = null');
  });
});
