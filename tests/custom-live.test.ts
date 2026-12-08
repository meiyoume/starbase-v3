/**
 * L1 单测：**自定义直播源解析与持久化**。
 *
 * 覆盖真实遇到过的五种形态：
 *   ① 标准 m3u（#EXTM3U + #EXTINF + group-title）
 *   ② 逐台头（#EXTVLCOPT:http-user-agent / http-referrer）
 *   ③ 同名多线路合并
 *   ④ `#genre#` 分组
 *   ⑤ txt（台名,地址；兼容全角逗号与 `=`）
 * 外加拦截：非法扩展名、空文件、超 64MB、不存在文件、非绝对路径。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseLiveSource, parseExtinf, isPlayableUrl, toLiveChannels, readLiveFile,
  guessSourceName, CustomLiveStore,
} from '../src/main/catalog/custom-live';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbx-live-'));
});
afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
});

/* ============================================================
   解析（纯函数）
   ============================================================ */

describe('直播源解析', () => {
  it('标准 m3u：#EXTM3U + group-title 正确落到频道上', () => {
    const r = parseLiveSource([
      '#EXTM3U',
      '#EXTINF:-1 tvg-name="CCTV1" group-title="央视",CCTV-1 综合',
      'http://a.example/cctv1.m3u8',
      '#EXTINF:-1 group-title="卫视",湖南卫视',
      'http://b.example/hunan.m3u8',
    ].join('\n'));
    expect(r.channels.length).toBe(2);
    expect(r.channels[0]!.name).toBe('CCTV-1 综合');
    expect(r.channels[0]!.group).toBe('央视');
    expect(r.channels[0]!.urls).toEqual(['http://a.example/cctv1.m3u8']);
    expect(r.channels[1]!.name).toBe('湖南卫视');
    expect(r.channels[1]!.group).toBe('卫视');
  });

  it('#EXTINF 显示名里的逗号不会被当成分隔符（引号感知）', () => {
    // 属性值里有逗号，显示名也含逗号
    const { name } = parseExtinf('#EXTINF:-1 tvg-name="A,B" group-title="测试,组",真实,名字');
    expect(name).toBe('真实,名字');
  });

  it('逐台头 #EXTVLCOPT（User-Agent / Referer）挂到对应频道', () => {
    const r = parseLiveSource([
      '#EXTM3U',
      '#EXTVLCOPT:http-user-agent=Mozilla/5.0 (Test UA)',
      '#EXTVLCOPT:http-referrer=https://ref.example/',
      '#EXTINF:-1,带头的台',
      'http://c.example/x.m3u8',
      '#EXTINF:-1,不带头的台',
      'http://d.example/y.m3u8',
    ].join('\n'));
    expect(r.channels.length).toBe(2);
    expect(r.channels[0]!.headers.userAgent).toContain('Mozilla/5.0');
    expect(r.channels[0]!.headers.referrer).toBe('https://ref.example/');
    // 第二条不能"继承"上一条的头（真实源的语义就是逐台）
    expect(r.channels[1]!.headers.userAgent).toBeUndefined();
  });

  it('同名多线路合并成一个频道，urls 按出现顺序累积', () => {
    const r = parseLiveSource([
      '#EXTM3U',
      '#EXTINF:-1,CCTV-1',
      'http://l1.example/a.m3u8',
      '#EXTINF:-1,CCTV-1',
      'http://l2.example/a.m3u8',
      '#EXTINF:-1,CCTV-1',
      'http://l3.example/a.m3u8',
    ].join('\n'));
    expect(r.channels.length).toBe(1);
    expect(r.channels[0]!.urls).toEqual([
      'http://l1.example/a.m3u8',
      'http://l2.example/a.m3u8',
      'http://l3.example/a.m3u8',
    ]);
    // 转成 LiveChannel 时名字上要标线路数（界面才知道有多线路）
    const chan = toLiveChannels(r.channels, 'src-x', '测试源');
    expect(chan.length).toBe(1);
    expect(chan[0]!.name).toContain('3 线路');
    expect(chan[0]!.url).toBe('http://l1.example/a.m3u8');
  });

  it('#genre# 分组：标记之后的所有频道归到该组，直到下一个标记', () => {
    const r = parseLiveSource([
      '#EXTM3U',
      '央视,#genre#',
      '#EXTINF:-1,CCTV-1',
      'http://a/1.m3u8',
      '#EXTINF:-1,CCTV-2',
      'http://a/2.m3u8',
      '地方台,#genre#',
      '#EXTINF:-1,湖南卫视',
      'http://a/3.m3u8',
    ].join('\n'));
    expect(r.channels.length).toBe(3);
    expect(r.channels[0]!.group).toBe('央视');
    expect(r.channels[1]!.group).toBe('央视');
    expect(r.channels[2]!.group).toBe('地方台');
  });

  it('txt 形态：台名,地址 / 全角逗号 / 等号 / 只有地址', () => {
    const r = parseLiveSource([
      'CCTV-1 综合,http://a/1.m3u8',
      '湖南卫视，http://a/2.m3u8',
      '浙江卫视=http://a/3.m3u8',
      'http://a/4.m3u8',
    ].join('\n'), '我的txt源');
    expect(r.channels.length).toBe(4);
    expect(r.channels[0]!.name).toBe('CCTV-1 综合');
    expect(r.channels[1]!.name).toBe('湖南卫视');
    expect(r.channels[2]!.name).toBe('浙江卫视');
    // 只有地址 → 自动编号
    expect(r.channels[3]!.name).toMatch(/频道 4/);
    expect(r.channels.every((c) => c.group === '我的txt源')).toBe(true);
  });

  it('非法协议/空行被跳过并计数（不静默吞掉）', () => {
    const r = parseLiveSource([
      '#EXTM3U',
      '#EXTINF:-1,正常台',
      'http://a/ok.m3u8',
      '#EXTINF:-1,坏台',
      'ftp://a/bad.m3u8',
      'javascript:alert(1)',
    ].join('\n'));
    expect(r.channels.length).toBe(1);
    expect(r.skipped).toBe(2);
  });

  it('空文件 → 0 频道 + 白话原因', () => {
    const r = parseLiveSource('   \n\n  ');
    expect(r.channels.length).toBe(0);
    expect(r.reason).toContain('空');
  });

  it('完全不认识的格式 → 0 频道 + 明确原因（不是静默空列表）', () => {
    const r = parseLiveSource('<html><body>404 Not Found</body></html>');
    expect(r.channels.length).toBe(0);
    expect(r.reason).toBeTruthy();
  });

  it('rtmp 也算可播（很多老源用它）', () => {
    expect(isPlayableUrl('rtmp://live.example/app/stream')).toBe(true);
    expect(isPlayableUrl('http://a/b.m3u8')).toBe(true);
    expect(isPlayableUrl('https://a/b.m3u8')).toBe(true);
    expect(isPlayableUrl('ftp://a/b.m3u8')).toBe(false);
    expect(isPlayableUrl('文件.m3u8')).toBe(false);
  });

  it('猜源名：URL 取文件名，本地取 basename', () => {
    expect(guessSourceName('https://a.example/iptv.m3u')).toBe('iptv');
    expect(guessSourceName('https://a.example/live/list.txt')).toBe('list');
    expect(guessSourceName('D:\\源\\我的频道.m3u8')).toBe('我的频道');
  });
});

/* ============================================================
   文件读取（白名单 + 上限）
   ============================================================ */

describe('本地源文件读取', () => {
  it('正常 .m3u 能读', () => {
    const p = join(dir, 'a.m3u');
    writeFileSync(p, '#EXTM3U\n#EXTINF:-1,台\nhttp://a/1.m3u8\n', 'utf8');
    const r = readLiveFile(p);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.text).toContain('#EXTM3U');
  });

  it('非法扩展名被拦（.mp4 / .exe / 无扩展名）', () => {
    for (const name of ['a.mp4', 'a.exe', 'a']) {
      const p = join(dir, name);
      writeFileSync(p, '#EXTM3U\n', 'utf8');
      const r = readLiveFile(p);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).toMatch(/只支持/);
    }
  });

  it('空文件被拦', () => {
    const p = join(dir, 'empty.m3u');
    writeFileSync(p, '', 'utf8');
    const r = readLiveFile(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('空');
  });

  it('不存在的文件 / 相对路径被拦', () => {
    const miss = readLiveFile(join(dir, 'nope.m3u'));
    expect(miss.ok).toBe(false);
    const rel = readLiveFile('a.m3u');
    expect(rel.ok).toBe(false);
    if (!rel.ok) expect(rel.error.message).toContain('绝对路径');
  });

  it('超过 64MB 被拦（用稀疏文件不算，这里造 65MB 真内容）', () => {
    const p = join(dir, 'huge.m3u');
    // 64MB = 67108864；写 65MB
    writeFileSync(p, Buffer.alloc(65 * 1024 * 1024, 0x61));
    const r = readLiveFile(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/太大/);
  });
});

/* ============================================================
   持久化
   ============================================================ */

describe('自定义源存储', () => {
  it('添加本地源 → 落盘 → 重建 Store 仍能读到频道', () => {
    const p = join(dir, 'mine.m3u');
    writeFileSync(p, [
      '#EXTM3U',
      '#EXTINF:-1 group-title="卫视",湖南卫视',
      'http://a/hunan.m3u8',
      '#EXTINF:-1 group-title="卫视",浙江卫视',
      'http://a/zhejiang.m3u8',
    ].join('\n'), 'utf8');

    const s1 = new CustomLiveStore(dir);
    const add = s1.add({ filePath: p, name: '我的源' });
    expect(add.ok).toBe(true);
    if (!add.ok) return;
    expect(add.data.channelCount).toBe(2);
    expect(add.data.origin).toBe('file');
    expect(s1.allChannels().length).toBe(2);

    // 新建一个 Store（模拟重启）：记录还在，rehydrate 后频道也回得来
    const s2 = new CustomLiveStore(dir);
    expect(s2.list().length).toBe(1);
    expect(s2.allChannels().length).toBe(0); // 还没 rehydrate
    s2.rehydrate();
    expect(s2.allChannels().length).toBe(2);
    expect(s2.allChannels()[0]!.kind).toBe('custom');
  });

  it('解析不出频道就不落盘（不给用户留一条 0 频道的坏源）', () => {
    const p = join(dir, 'bad.m3u');
    writeFileSync(p, '<html>404</html>', 'utf8');
    const s = new CustomLiveStore(dir);
    const r = s.add({ filePath: p });
    expect(r.ok).toBe(false);
    expect(s.list().length).toBe(0);
  });

  it('移除源：记录与频道一起消失', () => {
    const p = join(dir, 'x.m3u');
    writeFileSync(p, '#EXTM3U\n#EXTINF:-1,A\nhttp://a/1.m3u8\n', 'utf8');
    const s = new CustomLiveStore(dir);
    const add = s.add({ filePath: p });
    expect(add.ok).toBe(true);
    if (!add.ok) return;
    const rm = s.remove(add.data.id);
    expect(rm.ok).toBe(true);
    expect(s.list().length).toBe(0);
    expect(s.allChannels().length).toBe(0);
    // 再删同一条 → 白话错误
    expect(s.remove(add.data.id).ok).toBe(false);
  });

  it('本地文件被删掉后 rehydrate 把该源标成空（不崩）', () => {
    const p = join(dir, 'gone.m3u');
    writeFileSync(p, '#EXTM3U\n#EXTINF:-1,A\nhttp://a/1.m3u8\n', 'utf8');
    const s1 = new CustomLiveStore(dir);
    expect(s1.add({ filePath: p }).ok).toBe(true);
    rmSync(p);
    const s2 = new CustomLiveStore(dir);
    s2.rehydrate();
    expect(s2.list().length).toBe(1);       // 记录还在（用户能自己删）
    expect(s2.allChannels().length).toBe(0); // 但没频道
  });

  it('addFromText：在线拉取后的文本能直接落盘（离线验收走这条）', () => {
    const s = new CustomLiveStore(dir);
    const r = s.addFromText({
      url: 'http://example.com/iptv.m3u',
      text: '#EXTM3U\n#EXTINF:-1,Foo\nhttp://a/1.m3u8\n',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.origin).toBe('url');
    expect(r.data.channelCount).toBe(1);
    expect(s.allChannels()[0]!.url).toBe('http://a/1.m3u8');
  });

  it('配置文件损坏 → 从空开始，不抛异常', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live-sources.json'), '{ 这不是 json', 'utf8');
    const s = new CustomLiveStore(dir);
    expect(s.list()).toEqual([]);
  });

  it('网络地址与本地文件只能二选一', () => {
    const p = join(dir, 'a.m3u');
    writeFileSync(p, '#EXTM3U\n', 'utf8');
    const s = new CustomLiveStore(dir);
    const r = s.add({ url: 'http://a/b.m3u', filePath: p });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('只能选一个');
  });

  it('网络地址格式不对被拦（不是 http/https）', () => {
    const s = new CustomLiveStore(dir);
    const r = s.add({ url: 'ftp://a/b.m3u' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/http/);
  });
});
