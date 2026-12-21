/**
 * v4.6.9 续播单目录快路：历史记录带 `pdirFid` 时不再递归遍历整棵分享树。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resumeViaBrowseDir } from '../src/renderer/app/use-playback-actions';
import { passcodeOf } from '../src/shared/share-link';
import type { HistoryEntry } from '../src/shared/library';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

function entry(o: Partial<HistoryEntry>): HistoryEntry {
  return {
    id: 'h1', title: '凡人修仙传', sourceType: 'quark-share', fid: '', filePath: '', dirFid: '',
    shareKey: 'https://pan.quark.cn/s/abc123', currentTime: 90, duration: 2400, percent: 3.8,
    poster: '', updatedAt: 0, ...o,
  } as HistoryEntry;
}

const PAGE = {
  shareId: 'abc123', passcode: 'q1w2', stoken: 'st', shareTitle: '凡人修仙传', author: 'a',
  pdirFid: 'dir-season-2', crumbs: [], filteredCount: 0,
  folders: [],
  videos: [
    { fid: 's2e1', name: '第1集.mkv' },
    { fid: 's2e2', name: '第2集.mkv' },
    { fid: 's2e3', name: '第3集.mkv' },
  ],
};

function stubInvoke() {
  const calls: string[] = [];
  const invoke = vi.fn(async (cmd: string, args: any) => {
    calls.push(cmd);
    if (cmd === 'quark:browseShare') return { ok: true, data: { ...PAGE, pdirFid: args.pdirFid } };
    if (cmd === 'quark:playShareFile') return { ok: true, data: { ok: true, index: args.index, total: 3, title: '凡人修仙传', episodes: [] } };
    return { ok: false, error: { code: 'UNKNOWN', message: 'unexpected ' + cmd } };
  });
  return { invoke, calls };
}

describe('历史续播带 pdirFid 时走单目录快路', () => {
  it('按源 fid 精确命中：只取一个目录，不触发完整解析', async () => {
    const { invoke, calls } = stubInvoke();
    const r = await resumeViaBrowseDir(entry({ pdirFid: 'dir-season-2', episodeFid: 's2e2', episodeIndex: 1 }), invoke as any);
    expect(calls).toEqual(['quark:browseShare', 'quark:playShareFile']);
    expect(calls).not.toContain('quark:playShare');
    expect(invoke.mock.calls[0]![1]).toMatchObject({ shareId: 'abc123', pdirFid: 'dir-season-2' });
    expect(r && r.ok && r.data.index).toBe(1);
  });

  it('另一季的同名集不会被下标兜底误命中', async () => {
    const { invoke, calls } = stubInvoke();
    const r = await resumeViaBrowseDir(entry({ pdirFid: 'dir-season-2', episodeFid: 'fid-in-other-season', episodeIndex: 1 }), invoke as any);
    expect(r).toBeNull();
    expect(calls).toEqual(['quark:browseShare']);
  });

  it('没有 pdirFid 的旧记录直接回退完整解析，不发任何请求', async () => {
    const { invoke, calls } = stubInvoke();
    expect(await resumeViaBrowseDir(entry({ episodeIndex: 1 }), invoke as any)).toBeNull();
    expect(await resumeViaBrowseDir(entry({ pdirFid: '0', episodeIndex: 1 }), invoke as any)).toBeNull();
    expect(calls).toEqual([]);
  });

  it('目录取不到时静默回退，不抛错', async () => {
    const invoke = vi.fn(async () => ({ ok: false, error: { code: 'NETWORK', message: 'x' } }));
    expect(await resumeViaBrowseDir(entry({ pdirFid: 'dir-x', episodeFid: 's2e1' }), invoke as any)).toBeNull();
    const throwing = vi.fn(async () => { throw new Error('ipc down'); });
    expect(await resumeViaBrowseDir(entry({ pdirFid: 'dir-x', episodeFid: 's2e1' }), throwing as any)).toBeNull();
  });

  it('带提取码的分享把提取码一并带给目录接口', async () => {
    const { invoke } = stubInvoke();
    await resumeViaBrowseDir(entry({ shareKey: 'https://pan.quark.cn/s/abc123?pwd=q1w2', pdirFid: 'dir-season-2', episodeFid: 's2e1' }), invoke as any);
    expect(invoke.mock.calls[0]![1].passcode).toBe('q1w2');
    expect(passcodeOf('https://pan.quark.cn/s/abc123?pwd=q1w2')).toBe('q1w2');
    expect(passcodeOf('https://pan.quark.cn/s/abc123')).toBe('');
  });

  it('续播入口先试快路，未命中才回退 quark:playShare', () => {
    const src = read('src/renderer/app/use-playback-actions.ts');
    const fast = src.indexOf('resumeViaBrowseDir(h, ');
    const full = src.indexOf("? await bridge().invoke('quark:playShare'");
    expect(fast).toBeGreaterThan(-1);
    expect(full).toBeGreaterThan(fast);
    expect(src.slice(fast, full)).toContain('if (!r) {');
  });
});
