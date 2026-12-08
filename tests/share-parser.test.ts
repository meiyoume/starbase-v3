/**
 * L1 单测：**分享文案解析 + 集数排序 + 广告过滤 + 字幕匹配**。
 *
 * 全是纯函数，用真实的一整段分享文案（从微信/QQ 复制出来的样子）来测，
 * 不构造理想输入 —— 旧项目就是"只测干净输入"导致真机一贴就崩。
 */
import { describe, it, expect } from 'vitest';
import {
  parseShareText, parseEpisodeNumber, cnNumberToInt, sortEpisodes,
  cleanDirectoryEntries, matchSubtitle, buildEpisodes, classifyResolution,
  isVideoName, isSubtitleName, extOf, baseName,
} from '../src/main/quark/share-parser';
import type { QuarkEntry, ShareEpisode } from '../src/shared/ipc-contract';
import { QUARK_AD_JUNK_MAX_BYTES } from '../src/shared/constants';

const MB = 1024 * 1024;

function entry(name: string, size = 100 * MB, fid = name): QuarkEntry {
  return {
    fid, name, isDir: false, sizeBytes: size, modifiedAt: Date.now(),
    isVideo: isVideoName(name), isSubtitle: isSubtitleName(name),
  };
}

describe('分享文案提取', () => {
  it('完整的微信/QQ 分享文案：链接 + 提取码 + 标题全抽到', () => {
    const raw = `我用夸克网盘给你分享了「流浪地球2.2023.2160p」，点击链接或复制整段内容，
打开「夸克APP」即可获取。
链接：https://pan.quark.cn/s/0123456789ab
提取码：x7k9`;
    const r = parseShareText(raw);
    expect(r).not.toBeNull();
    expect(r!.shareId).toBe('0123456789ab');
    expect(r!.passcode).toBe('x7k9');
    expect(r!.title).toContain('流浪地球2');
  });

  it('无协议头的裸链接也能识别', () => {
    const r = parseShareText('看这个 pan.quark.cn/s/abcdef123456 提取码 8k2m');
    expect(r!.shareId).toBe('abcdef123456');
    expect(r!.passcode).toBe('8k2m');
  });

  it('密码在 query 里（?pwd=xxxx）', () => {
    const r = parseShareText('https://pan.quark.cn/s/aaaabbbbcccc?pwd=9z3q');
    expect(r!.shareId).toBe('aaaabbbbcccc');
    expect(r!.passcode).toBe('9z3q');
  });

  it('全角冒号 + 空格 + 「密码」写法', () => {
    const r = parseShareText('链接 https://pan.quark.cn/s/111122223333\n密码 ： ab12');
    expect(r!.passcode).toBe('ab12');
  });

  it('提取码单独占一行（4 位）', () => {
    const r = parseShareText('https://pan.quark.cn/s/999988887777\n\nk3j9\n');
    expect(r!.passcode).toBe('k3j9');
  });

  it('没有提取码（公开分享）也能解析', () => {
    const r = parseShareText('https://pan.quark.cn/s/deadbeefcafe');
    expect(r!.shareId).toBe('deadbeefcafe');
    expect(r!.passcode).toBe('');
  });

  it('不是夸克链接 → null（不能瞎猜）', () => {
    expect(parseShareText('https://www.bilibili.com/video/BV1xx')).toBeNull();
    expect(parseShareText('这段文字里根本没有链接')).toBeNull();
    expect(parseShareText('')).toBeNull();
  });

  it('百度网盘/阿里云盘链接不能误判成夸克', () => {
    expect(parseShareText('https://pan.baidu.com/s/1abcDEF')).toBeNull();
    expect(parseShareText('https://www.aliyundrive.com/s/xyz')).toBeNull();
  });

  it('前面带子域的链接也认（避免漏 rec.quark.cn 之类）', () => {
    const r = parseShareText('https://rec.pan.quark.cn/s/abcdefabcdef');
    expect(r!.shareId).toBe('abcdefabcdef');
  });
});

describe('自然集数解析', () => {
  it('第X集 / 第X话（阿拉伯与中文数字）', () => {
    expect(parseEpisodeNumber('某剧.第01集.mkv')).toBe(1);
    expect(parseEpisodeNumber('某剧 第12话.mp4')).toBe(12);
    expect(parseEpisodeNumber('某剧.第十二集.mkv')).toBe(12);
    expect(parseEpisodeNumber('某剧.第二十三集.mkv')).toBe(23);
  });

  it('S01E01 / E05 / EP07', () => {
    expect(parseEpisodeNumber('Show.S02E03.1080p.mkv')).toBe(3);
    expect(parseEpisodeNumber('Show - E05 [1080p].mkv')).toBe(5);
    expect(parseEpisodeNumber('Show.EP07.mkv')).toBe(7);
  });

  it('纯数字文件名', () => {
    expect(parseEpisodeNumber('07.mp4')).toBe(7);
    expect(parseEpisodeNumber('123.mkv')).toBe(123);
  });

  it('[Group] Title - 07 [1080p] 这种取末尾序号', () => {
    expect(parseEpisodeNumber('[Lilith-Raws] Some Anime - 07 [Baha][1080p].mkv')).toBe(7);
  });

  it('分辨率不能被当成集数（1080/2160/720）', () => {
    expect(parseEpisodeNumber('movie.1080p.mkv')).toBe(0);
    expect(parseEpisodeNumber('movie.2160p.HDR.mp4')).toBe(0);
    expect(parseEpisodeNumber('movie.720.mkv')).toBe(0);
  });

  it('解析不出返回 0（不抛异常）', () => {
    expect(parseEpisodeNumber('some-random-name.mkv')).toBe(0);
    expect(parseEpisodeNumber('')).toBe(0);
  });

  it('中文数字转换（一~九十九、一百零二）', () => {
    expect(cnNumberToInt('一')).toBe(1);
    expect(cnNumberToInt('十')).toBe(10);
    expect(cnNumberToInt('十二')).toBe(12);
    expect(cnNumberToInt('二十')).toBe(20);
    expect(cnNumberToInt('二十三')).toBe(23);
    expect(cnNumberToInt('九十九')).toBe(99);
    expect(cnNumberToInt('一百')).toBe(100);
    expect(cnNumberToInt('一百零二')).toBe(102);
  });
});

describe('集数排序（自然序）', () => {
  it('1,2,10 按自然序（不是字典序 1,10,2）', () => {
    const eps: ShareEpisode[] = [
      { fid: 'c', name: 'E10.mkv', sizeBytes: 1, episode: 10 },
      { fid: 'a', name: 'E2.mkv', sizeBytes: 1, episode: 2 },
      { fid: 'b', name: 'E1.mkv', sizeBytes: 1, episode: 1 },
    ];
    expect(sortEpisodes(eps).map((e) => e.episode)).toEqual([1, 2, 10]);
  });

  it('解析不出集数的排最后（但仍保留，不丢）', () => {
    const eps: ShareEpisode[] = [
      { fid: 'x', name: '花絮.mkv', sizeBytes: 1, episode: 0 },
      { fid: 'a', name: 'E01.mkv', sizeBytes: 1, episode: 1 },
    ];
    const out = sortEpisodes(eps);
    expect(out[0]!.episode).toBe(1);
    expect(out[out.length - 1]!.episode).toBe(0);
    expect(out.length).toBe(2);
  });
});

describe('广告过滤 / 字幕匹配', () => {
  it('小体积宣传片被判为广告（同目录有更大正片时）', () => {
    const entries = [
      entry('电影正片.mp4', 800 * MB),
      entry('加群看更多.mp4', 8 * MB),
      entry('扫码关注.mp4', 3 * MB),
    ];
    const r = cleanDirectoryEntries(entries);
    expect(r.videos.map((v) => v.name)).toEqual(['电影正片.mp4']);
    expect(r.filtered.length).toBe(2);
  });

  it('**只有一个小视频时不误杀**（可能是真的短片）', () => {
    const entries = [entry('短片.mp4', 5 * MB)];
    const r = cleanDirectoryEntries(entries);
    expect(r.videos.length).toBe(1);
  });

  it('文件名带广告词的一律过滤（哪怕体积很大）', () => {
    const entries = [
      entry('正片.mp4', 800 * MB),
      entry('最新地址发布页.mp4', 900 * MB),
      entry('客服微信.mp4', 700 * MB),
    ];
    const r = cleanDirectoryEntries(entries);
    expect(r.videos.map((v) => v.name)).toEqual(['正片.mp4']);
  });

  it('图片/txt 不进视频列表，但记入 filtered', () => {
    const entries = [
      entry('正片.mp4', 800 * MB),
      entry('封面.jpg', 2 * MB),
      entry('说明.txt', 1 * 1024),
    ];
    const r = cleanDirectoryEntries(entries);
    expect(r.videos.length).toBe(1);
    expect(r.filtered.some((n) => n.endsWith('.jpg'))).toBe(true);
    expect(r.filtered.some((n) => n.endsWith('.txt'))).toBe(true);
  });

  it('字幕单独识别（不进视频列表）', () => {
    const entries = [
      entry('正片.mp4', 800 * MB),
      entry('正片.chs.srt', 40 * 1024),
      entry('正片.ass', 60 * 1024),
      entry('正片.vtt', 30 * 1024),
    ];
    const r = cleanDirectoryEntries(entries);
    expect(r.videos.length).toBe(1);
    expect(r.subtitles.length).toBe(3);
  });

  it('字幕匹配：同名优先（忽略语言后缀）', () => {
    const video = entry('Movie.2023.1080p.mkv', 800 * MB);
    const subs = [entry('Movie.2023.1080p.chs.srt'), entry('Other.srt')];
    const m = matchSubtitle(video, subs);
    expect(m!.name).toBe('Movie.2023.1080p.chs.srt');
  });

  it('字幕匹配：同集数其次', () => {
    const video = entry('Show.E05.1080p.mkv', 800 * MB);
    const subs = [entry('Show.E04.chs.srt'), entry('Show.E05.chs.ass')];
    expect(matchSubtitle(video, subs)!.name).toBe('Show.E05.chs.ass');
  });

  it('字幕匹配：只有一个字幕就直接用（单集电影常见）', () => {
    const video = entry('Movie.mkv', 800 * MB);
    const subs = [entry('随便什么名字.srt')];
    expect(matchSubtitle(video, subs)!.name).toBe('随便什么名字.srt');
  });

  it('没有字幕返回 null', () => {
    expect(matchSubtitle(entry('a.mkv'), [])).toBeNull();
  });

  it('buildEpisodes：视频 + 字幕配对成列表', () => {
    const videos = [entry('E01.mkv', 500 * MB), entry('E02.mkv', 500 * MB)];
    const subs = [entry('E01.chs.srt'), entry('E02.chs.srt')];
    const eps = buildEpisodes(videos, subs);
    expect(eps.length).toBe(2);
    expect(eps[0]!.episode).toBe(1);
    expect(eps[0]!.subtitleName).toContain('E01');
    expect(eps[1]!.subtitleName).toContain('E02');
  });
});

describe('分流判定', () => {
  it('0 个视频 → empty', () => {
    expect(classifyResolution([])).toBe('empty');
  });
  it('1 个视频 → single（即使名字里没集数）', () => {
    expect(classifyResolution([{ fid: 'a', name: '电影.mp4', sizeBytes: 1, episode: 0 }])).toBe('single');
  });
  it('2 个视频 → series（哪怕集数都是 0，用户就是传了上下集）', () => {
    expect(classifyResolution([
      { fid: 'a', name: '上集.mp4', sizeBytes: 1, episode: 0 },
      { fid: 'b', name: '下集.mp4', sizeBytes: 1, episode: 0 },
    ])).toBe('series');
  });
});

describe('文件名工具', () => {
  it('extOf / baseName', () => {
    expect(extOf('a.MKV')).toBe('.mkv');
    expect(extOf('noext')).toBe('');
    expect(baseName('dir/a.mp4')).toBe('a');
    expect(baseName('a.b.c.mkv')).toBe('a.b.c');
  });
  it('isVideoName / isSubtitleName', () => {
    expect(isVideoName('x.mp4')).toBe(true);
    expect(isVideoName('x.mkv')).toBe(true);
    expect(isVideoName('x.jpg')).toBe(false);
    expect(isSubtitleName('x.srt')).toBe(true);
    expect(isSubtitleName('x.ssa')).toBe(true);
    expect(isSubtitleName('x.mp4')).toBe(false);
  });
});

describe('常量口径', () => {
  it('广告阈值是 20MB', () => {
    expect(QUARK_AD_JUNK_MAX_BYTES).toBe(20 * 1024 * 1024);
  });
});
