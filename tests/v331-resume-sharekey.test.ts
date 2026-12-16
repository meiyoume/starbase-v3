import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**v3.3.1 首页「继续观看」100% 播不了** 的根因与修复。
 *
 * 真机复现链条（源码直审已定位到具体行）：
 *  1. `service.ts` 里 `shareKey` 存的是 `res.shareId` 这个**裸 id**；
 *  2. `App.tsx resumeFromHistory()` 把它原样喂给 `quark:playShare`；
 *  3. `share-parser.ts` 只认 `pan.quark.cn/s/<id>` → 返回 null；
 *  4. 用户点卡片 = 必失败（库里现存的 `Coward 2026` 记录全是这个形状）。
 *
 * 修复口径：落盘存完整链接；读旧数据自动补前缀；去重键归一成裸 id；
 * 失效给出白话文案 + 卡片「×」可删。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildShareLink, isBareShareId, isShareLink, normalizeShareKey, shareIdOf, shareKeyId,
} from '../src/shared/share-link';
import { parseShareText } from '../src/main/quark/share-parser';
import { explainResumeFailure } from '../src/shared/library';
import { historyId } from '../src/main/library/store';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

describe('shareKey：落盘必须是完整链接', () => {
  it('buildShareLink 产出可直接解析的链接', () => {
    expect(buildShareLink('0123456789ab')).toBe('https://pan.quark.cn/s/0123456789ab');
    expect(buildShareLink('0123456789ab', 'x7k9')).toBe('https://pan.quark.cn/s/0123456789ab?pwd=x7k9');
    /** 空提取码不拼 `?pwd=` */
    expect(buildShareLink('0123456789ab', '')).toBe('https://pan.quark.cn/s/0123456789ab');
    expect(buildShareLink('  abc123  ', '  ')).toBe('https://pan.quark.cn/s/abc123');
  });

  it('裸 id 判定收得足够紧（不误判链接/整段文案）', () => {
    expect(isBareShareId('0123456789ab')).toBe(true);
    expect(isBareShareId('abcDEF12')).toBe(true);
    expect(isBareShareId('0123456789abcdef0123456789abcdef')).toBe(true);  // 32 位
    expect(isBareShareId('abc12')).toBe(false);                            // 太短
    expect(isBareShareId('https://pan.quark.cn/s/0123456789ab')).toBe(false);
    expect(isBareShareId('pan.quark.cn/s/0123')).toBe(false);
    expect(isBareShareId('我用夸克网盘给你分享了「X」')).toBe(false);
    expect(isBareShareId('')).toBe(false);
  });

  it('normalizeShareKey：旧裸 id 补全、新链接原样', () => {
    expect(normalizeShareKey('0123456789ab')).toBe('https://pan.quark.cn/s/0123456789ab');
    expect(normalizeShareKey('0123456789ab', 'x7k9')).toBe('https://pan.quark.cn/s/0123456789ab?pwd=x7k9');
    const full = 'https://pan.quark.cn/s/0123456789ab?pwd=x7k9';
    expect(normalizeShareKey(full)).toBe(full);
    expect(normalizeShareKey('')).toBe('');
  });

  it('⚠ 补全后的链接必须真的能被解析器吃回去', () => {
    const p = parseShareText(normalizeShareKey('0123456789ab', 'x7k9'));
    expect(p).not.toBeNull();
    expect(p?.shareId).toBe('0123456789ab');
    expect(p?.passcode).toBe('x7k9');
  });

  it('解析器自己也认识裸 id（双保险）', () => {
    expect(parseShareText('0123456789ab')?.shareId).toBe('0123456789ab');
    /** 但整段乱七八糟的文案仍然不能被当成 id */
    expect(parseShareText('随便一段没有链接的话')).toBeNull();
  });

  it('shareIdOf / shareKeyId 从两种形态里都取到同一个裸 id', () => {
    expect(shareIdOf('0123456789ab')).toBe('0123456789ab');
    expect(shareIdOf('https://pan.quark.cn/s/0123456789ab?pwd=x7k9')).toBe('0123456789ab');
    expect(shareIdOf('https://example.com/x')).toBe('');
    expect(shareKeyId('0123456789ab')).toBe('0123456789ab');
    expect(shareKeyId('https://pan.quark.cn/s/0123456789ab')).toBe('0123456789ab');
    /** 取不到就退回原串，不让数据从列表里消失 */
    expect(shareKeyId('https://example.com/x')).toBe('https://example.com/x');
  });

  it('isShareLink 只认夸克分享域名', () => {
    expect(isShareLink('https://pan.quark.cn/s/abc123')).toBe(true);
    expect(isShareLink('pan.quark.cn/s/abc123')).toBe(true);
    expect(isShareLink('abc123')).toBe(false);
    expect(isShareLink('https://pan.quark.cn/other')).toBe(false);
  });
});

describe('⚠ 续播去重键：换存法不能把老记录变孤儿', () => {
  it('裸 id 与完整链接算出同一个 historyId', () => {
    /**
     * 这是最隐蔽的一个坑：`historyId()` 直接用 `shareKey` 拼业务键。
     * 如果 v3.3.1 只改落盘值不做归一，老记录键是 `quark-share|0123abcd`、
     * 新记录键是 `quark-share|https://pan.quark.cn/s/0123abcd`
     * → 同一条视频两条记录，**老进度再也读不到**（表现为"续播失效"）。
     */
    const bare = historyId({ sourceType: 'quark-share', shareKey: '0123456789ab' });
    const full = historyId({ sourceType: 'quark-share', shareKey: 'https://pan.quark.cn/s/0123456789ab' });
    const fullPwd = historyId({ sourceType: 'quark-share', shareKey: 'https://pan.quark.cn/s/0123456789ab?pwd=x7k9' });
    expect(bare).toBe('quark-share|0123456789ab');
    expect(full).toBe(bare);
    expect(fullPwd).toBe(bare);
  });

  it('网盘自有文件仍按 fid 建键（没回归）', () => {
    expect(historyId({ sourceType: 'quark', fid: 'fid123' })).toBe('quark|fid123');
    expect(historyId({ sourceType: 'local', filePath: 'D:/a.mp4' })).toBe('local|D:/a.mp4');
  });
});

describe('历史记录迁移（store.ts）', () => {
  const store = read('src/main/library/store.ts');

  it('加载时把旧裸 id 升格成完整链接', () => {
    expect(store).toContain('migrateShareKeys');
    expect(store).toContain('normalizeShareKey(h.shareKey)');
    expect(store).toContain('shareKeyId(h.shareKey)');
    /** 迁移结果必须落盘，否则每次启动都重算、界面上仍是旧值 */
    expect(store).toContain('this.write(this.historyPath');
  });

  it('收藏也统一存完整链接（点收藏续播同样会被解析器拒）', () => {
    expect(store).toContain('shareKey: normalizeShareKey(input.shareKey');
  });
});

describe('失效分享的白话提示', () => {
  it('BAD_INPUT 类失效 → 说清"分享没了"并指路「×」', () => {
    const msg = explainResumeFailure(
      { code: 'BAD_INPUT', message: '这段文字里没找到夸克分享链接' }, 'Coward 2026',
    );
    expect(msg).toContain('Coward 2026');
    expect(msg).toContain('失效');
    expect(msg).toContain('×');
    /** 不许把解析器内部术语直接甩给用户 */
    expect(msg).not.toContain('这段文字里没找到');
  });

  it('登录态失效 → 指路扫码而不是「×」', () => {
    expect(explainResumeFailure({ code: 'AUTH', message: '' }, 'X')).toContain('登录');
  });

  it('网络类 → 让用户重试', () => {
    const msg = explainResumeFailure({ code: 'NETWORK', message: '连不上' }, 'X');
    expect(msg).toContain('网络');
  });

  it('其它错误保留原始文案（不吞信息）', () => {
    const msg = explainResumeFailure({ code: 'ENGINE', message: '播放器起不来' }, 'X');
    expect(msg).toContain('播放器起不来');
  });
});

describe('接线：resumeFromHistory 与继续观看卡片', () => {
  const app = read('src/renderer/app/App.tsx');
  const discover = read('src/renderer/app/DiscoverPage.tsx');
  const service = read('src/main/quark/service.ts');

  it('App 续播前把裸 id 补成完整链接（并兼容多集 #ep=N 后缀）', () => {
    expect(app).toContain("normalizeShareKey");
    expect(app).toContain("from '../../shared/share-link'");
    expect(app).toContain('normalizeShareKey(parsedKey.cleanKey)');
  });

  it('App 失败时回源页 + 白话提示（不再干停在播放页）', () => {
    expect(app).toContain('explainResumeFailure(r.error, h.title)');
    expect(app).toContain("setNav(from === 'discover' ? 'discover'");
  });

  it('service.playShare 也兼容裸 id（双保险，并解析多集 #ep=N）', () => {
    expect(service).toContain('normalizeShareKey(cleanKey)');
    expect(service).toContain('this.resolve(normalized,');
  });

  it('service 落盘存完整链接', () => {
    expect(service).toContain('shareKey: buildShareLink(res.shareId, res.passcode)');
  });

  it('继续观看卡片有「×」删除按钮，且不会顺带触发续播', () => {
    expect(discover).toContain('data-role="resume-dismiss"');
    expect(discover).toContain('onResumeDismiss');
    /** 必须 stopPropagation，否则点 × 会同时开播 */
    expect(discover).toContain('e.stopPropagation()');
    /**
     * ⚠ 外层不能是 `<button>`（按钮嵌按钮：React 警告 + 内层点击被吞）
     */
    expect(discover).toContain('role="button"');
  });

  it('App 侧删除走 library:removeHistory 并刷新横条', () => {
    expect(app).toContain("bridge().invoke('library:removeHistory', cur.id)");
    expect(app).toContain('dismissResumeEntry');
  });
});
