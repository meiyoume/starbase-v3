/**
 * 分享解析的**快速模式**单测（离线，mock QuarkApi）。
 *
 * 背景（真机实测）：搜盘站点给的分享大量是几百条的大合集，
 * 完整展开走 `maxEntries=600` 次限速请求（1.5s/次）→
 * 用户点「直接播放」后 2 分钟还没出画。
 * 快速模式必须做到"拿到第一个可播视频就停"。
 */
import { describe, it, expect } from 'vitest';
import { resolveShare } from '../src/main/quark/share-resolver';

interface FakeEntry {
  fid: string;
  name: string;
  isDir: boolean;
  size?: number;
  shareFidToken?: string;
}

/** 造一个按目录树返回的假 QuarkApi */
function fakeApi(tree: Record<string, FakeEntry[]>) {
  const calls: string[] = [];
  return {
    calls,
    api: {
      hasSession: () => true,
      shareToken: async () => ({ ok: true, data: 'fake-stoken' }),
      shareDir: async (_pwdId: string, _stoken: string, pdirFid: string) => {
        calls.push(pdirFid || '0');
        const entries = tree[pdirFid || '0'];
        if (!entries) return { ok: false, error: { code: 'NETWORK', message: '目录不存在' } };
        /**
         * ⚠ **不要自动补 token**：`share_fid_token` 缺失是真机 404 的根因，
         * mock 必须如实反映"条目有没有 token"，否则测不出回退逻辑。
         * 只有显式给了 `shareFidToken` 的条目才带 token。
         */
        return { ok: true, data: entries.map((e) => ({ ...e })) };
      },
    } as unknown as Parameters<typeof resolveShare>[1],
  };
}

const MP4 = (fid: string, name: string, size = 4 * 1024 * 1024 * 1024): FakeEntry =>
  ({ fid, name, isDir: false, size, shareFidToken: 'tk-' + fid });

const DIR = (fid: string, name: string): FakeEntry => ({ fid, name, isDir: true });

/** 一个大合集：20 个季目录，每季 30 集 */
function bigTree(): Record<string, FakeEntry[]> {
  const t: Record<string, FakeEntry[]> = {};
  const root: FakeEntry[] = [];
  for (let s = 1; s <= 20; s++) {
    root.push(DIR(`d${s}`, `第${s}季`));
    const eps: FakeEntry[] = [];
    for (let e = 1; e <= 30; e++) eps.push(MP4(`s${s}e${e}`, `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}.mp4`));
    t[`d${s}`] = eps;
  }
  t['0'] = root;
  return t;
}

const SHARE = 'https://pan.quark.cn/s/abcdef123456';

describe('分享解析：快速模式（搜盘一键播放）', () => {
  it('大合集：快速模式只展开到第一个有视频的目录就停', async () => {
    const tree = bigTree();
    const { api, calls } = fakeApi(tree);
    const r = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.resolution.episodes.length).toBeGreaterThan(0);
    /** 根 + 第一个季目录 = 2 次请求；完整展开要 21 次 */
    expect(calls.length).toBeLessThanOrEqual(3);
  });

  it('不加快速模式时会展开全部 20 个季（对照组）', async () => {
    const tree = bigTree();
    const { api, calls } = fakeApi(tree);
    const r = await resolveShare(SHARE, api, { maxEntries: 10000 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    /** 20 季 × 30 集 = 600 集 */
    expect(r.data.resolution.episodes.length).toBe(600);
    expect(calls.length).toBe(21);
  });

  it('单文件分享：快速模式 1 次请求就够', async () => {
    const { api, calls } = fakeApi({ '0': [MP4('f1', '电影 4K.mp4')] });
    const r = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.resolution.episodes).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('平铺剧集：快速模式本层就拿全，不递归', async () => {
    const eps = Array.from({ length: 10 }, (_, i) => MP4(`e${i}`, `E${i + 1}.mp4`));
    const { api, calls } = fakeApi({ '0': eps });
    const r = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.resolution.episodes).toHaveLength(10);
    expect(calls).toHaveLength(1);
  });

  it('快速模式仍然保留 share_fid_token（转存必需）', async () => {
    const { api } = fakeApi({ '0': [MP4('f1', '片.mp4')] });
    const r = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.fidTokens.get('f1')).toBe('tk-f1');
  });

  it('空分享（只有广告图片）快速模式也能正常返回 empty 而不是挂住', async () => {
    const { api } = fakeApi({
      '0': [{ fid: 'img1', name: '扫码关注.jpg', isDir: false, size: 200 * 1024 }],
    });
    const r = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    /** jpg 不是视频，会被过滤掉 → episodes 为空 */
    expect(r.data.resolution.episodes).toHaveLength(0);
  });

  it('根目录只有说明文件时，快速模式仍继续往子目录找（真机大量分享就是这样）', async () => {
    const tree: Record<string, FakeEntry[]> = {
      '0': [
        { fid: 'txt1', name: '必看说明.txt', isDir: false, size: 2048 },
        { fid: 'jpg1', name: '扫码关注.jpg', isDir: false, size: 100 * 1024 },
        DIR('d1', '第一季'),
      ],
      'd1': [MP4('e1', 'S01E01.mp4'), MP4('e2', 'S01E02.mp4')],
    };
    const { api, calls } = fakeApi(tree);
    const r = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    /** 关键：拿到了子目录里的视频，而不是"根目录没视频就放弃" */
    expect(r.data.resolution.episodes.length).toBeGreaterThan(0);
    expect(r.data.resolution.episodes[0]!.name).toContain('S01E01');
    /** 根 + d1 = 2 次请求 */
    expect(calls).toEqual(['0', 'd1']);
  });

  it('快速模式缺 share_fid_token 时，完整解析能补齐（转存 404 的回退依据）', async () => {
    /**
     * 真机事故：快速模式跳过了部分目录，`fidTokens` 里缺条目 →
     * `saveShare` 收到空 token → 夸克回 404。
     * 这里验证"完整解析能拿到完整 token 集合"，也就是回退方案成立。
     */
    const tree: Record<string, FakeEntry[]> = {
      '0': [DIR('d1', '第一季'), DIR('d2', '第二季')],
      /** 第一季里的文件**故意不给 token**（模拟快速模式漏记） */
      'd1': [{ fid: 'e1', name: 'E1.mp4', isDir: false, size: 1024 * 1024 * 1024 }],
      'd2': [MP4('e2', 'E2.mp4')],
    };
    const { api } = fakeApi(tree);

    const fast = await resolveShare(SHARE, api, { stopAtFirstVideo: true });
    expect(fast.ok).toBe(true);
    if (!fast.ok) return;
    /** 快速模式下只展开到 d1，e1 的 token 缺失（这正是 404 的触发条件） */
    const fastFid = fast.data.resolution.episodes[0]!.fid;
    expect(fastFid).toBe('e1');
    expect(fast.data.fidTokens.get(fastFid)).toBeUndefined();

    /** 完整解析会展开所有目录，拿到全部视频（含带 token 的 e2） */
    const full = await resolveShare(SHARE, api, { maxEntries: 1000 });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(full.data.resolution.episodes.map((e) => e.fid)).toEqual(['e1', 'e2']);
    expect(full.data.fidTokens.get('e2')).toBeTruthy();
    /** e1 本身就没 token（源里就缺），完整解析也补不出来 —— 这种条目转存必然失败 */
    expect(full.data.fidTokens.get('e1')).toBeUndefined();
  });
});
