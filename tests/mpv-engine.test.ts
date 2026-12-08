/**
 * L1 单测：mpv 引擎的**纯逻辑部分**（NDJSON 半包/粘包、请求头清洗、音量单位）。
 *
 * 这些是旧项目真机踩过的坑，全部用纯函数锁住，不需要真起 mpv。
 */
import { describe, it, expect } from 'vitest';
import { NdjsonLineBuffer, splitHeaders, toMpvVolume } from '../src/main/stage/mpv-engine';
import { volume } from '../src/shared/types';

describe('NDJSON 行缓冲', () => {
  it('一次给一整行', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"a":1}\n')).toEqual(['{"a":1}']);
  });

  it('**粘包**：一次给三行要切出三条', () => {
    const b = new NdjsonLineBuffer();
    const out = b.push('{"a":1}\n{"b":2}\n{"c":3}\n');
    expect(out).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('**半包**：一行分两段到达', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"event":"pro')).toEqual([]);
    expect(b.push('perty"}\n')).toEqual(['{"event":"property"}']);
  });

  it('半包 + 粘包混合（真实场景）', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"id":1}')).toEqual([]);
    expect(b.push('\n{"id":2}\n{"id"')).toEqual(['{"id":1}', '{"id":2}']);
    expect(b.push(':3}\n')).toEqual(['{"id":3}']);
    expect(b.pending()).toBe('');
  });

  it('CRLF 也能处理', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"a":1}\r\n')).toEqual(['{"a":1}']);
  });

  it('空行被丢弃（不会让 JSON.parse 抛）', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('\n\n{"a":1}\n\n')).toEqual(['{"a":1}']);
  });

  it('超长无换行的缓冲被丢弃（防内存爆）', () => {
    const b = new NdjsonLineBuffer();
    b.push('x'.repeat(5 * 1024 * 1024));
    expect(b.pending()).toBe('');
  });

  it('reset 清空', () => {
    const b = new NdjsonLineBuffer();
    b.push('{"partial"');
    b.reset();
    expect(b.pending()).toBe('');
  });
});

describe('请求头清洗', () => {
  it('Referer/Referrer 走原生属性，不进 header 列表', () => {
    const r = splitHeaders({ Referer: 'https://a.com/', 'Referrer': 'https://b.com/' });
    expect(r.referrer).toBe('https://b.com/');
    expect(r.headerFields).toEqual([]);
  });

  it('User-Agent 走原生属性', () => {
    const r = splitHeaders({ 'User-Agent': 'Mozilla/5.0 X' });
    expect(r.userAgent).toBe('Mozilla/5.0 X');
    expect(r.headerFields).toEqual([]);
  });

  it('**含逗号的头原样保留**（Cookie: a=1,b=2 不能被切）', () => {
    const r = splitHeaders({ Cookie: 'a=1,b=2', 'Accept-Language': 'zh-CN,zh;q=0.9' });
    expect(r.headerFields).toContain('Cookie: a=1,b=2');
    expect(r.headerFields).toContain('Accept-Language: zh-CN,zh;q=0.9');
  });

  it('**含 CR/LF/NUL 的头被丢弃**（防注入拆命令）', () => {
    const r = splitHeaders({
      'X-Bad': 'value\r\nloadfile http://evil',
      'X-Nul': 'a\0b',
      'X-Ok': 'fine',
    });
    expect(r.headerFields).toEqual(['X-Ok: fine']);
    expect(r.dropped.length).toBe(2);
  });

  it('空 map / undefined 都安全', () => {
    expect(splitHeaders(undefined).headerFields).toEqual([]);
    expect(splitHeaders({}).headerFields).toEqual([]);
  });

  it('Referer 同时出现在列表里不会重复（只走原生属性）', () => {
    const r = splitHeaders({ referer: 'https://x/', 'X-A': '1' });
    expect(r.headerFields).toEqual(['X-A: 1']);
    expect(r.referrer).toBe('https://x/');
  });
});

describe('音量单位', () => {
  it('toMpvVolume 输出 0~100 整数', () => {
    expect(toMpvVolume(volume(75))).toBe(75);
    expect(toMpvVolume(volume(0))).toBe(0);
    expect(toMpvVolume(volume(100))).toBe(100);
  });

  it('**0.9 不会被当成 0.9%**（它是 0~100 口径的 0.9 → 1）', () => {
    expect(toMpvVolume(volume(0.9))).toBe(1);
  });

  it('非有限值兜底为 100（不会静音）', () => {
    expect(toMpvVolume(NaN)).toBe(100);
    expect(toMpvVolume(Number.POSITIVE_INFINITY)).toBe(100);
  });

  it('超范围钳住', () => {
    expect(toMpvVolume(-50)).toBe(0);
    expect(toMpvVolume(999)).toBe(100);
  });
});

describe('引擎启动参数与 dispose（源码级守卫）', () => {
  const src = (() => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { join } = require('node:path') as typeof import('node:path');
    return readFileSync(join(__dirname, '..', 'src', 'main', 'stage', 'mpv-engine.ts'), 'utf8') as string;
  })();

  it('启动参数包含必需的八项（且**不含 --wid**）', () => {
    const required = [
      '--idle=yes', '--no-border', '--no-window-dragging', '--no-osd-bar',
      '--osc=no', '--hwdec=auto-safe', '--cache=yes', '--demuxer-max-bytes=64MiB', '--keep-open=yes',
    ];
    for (const flag of required) expect(src).toContain(flag);
    expect(src).not.toMatch(/'--wid=/);
  });

  it('生成 input.conf 把鼠标事件发回主进程', () => {
    expect(src).toContain('script-message sbx-left-click');
    expect(src).toContain('script-message sbx-dbl-click');
    expect(src).toContain('script-message sbx-wheel-up');
    expect(src).toContain('script-message sbx-wheel-down');
    expect(src).toContain('MBTN_LEFT script-message');
    expect(src).toContain('MBTN_LEFT_DBL script-message');
    expect(src).toContain('WHEEL_UP script-message');
    expect(src).toContain('WHEEL_DOWN script-message');
  });

  it('每次起播强制重设 referrer / user-agent / http-header-fields', () => {
    expect(src).toMatch(/setProp\('http-header-fields'/);
    expect(src).toMatch(/setProp\('referrer'/);
    expect(src).toMatch(/setProp\('user-agent'/);
    // 顺序：先清空头，再 loadfile
    const headerAt = src.indexOf("setProp('http-header-fields'");
    const loadAt = src.indexOf("'loadfile'");
    expect(headerAt).toBeGreaterThan(-1);
    expect(loadAt).toBeGreaterThan(headerAt);
  });

  it('每次起播强制重设 volume 与 mute（长驻进程会留上一台的状态）', () => {
    expect(src).toMatch(/setProp\('volume',\s*toMpvVolume\(/);
    expect(src).toMatch(/setProp\('mute',\s*this\.state\.muted\)/);
  });

  it('observe_property 用**整数 id**，并维护 id→名字映射', () => {
    expect(src).toMatch(/propNames/);
    expect(src).toMatch(/nextPropId\+\+/);
    expect(src).toMatch(/\['observe_property',\s*id,\s*name\]/);
    expect(src).toContain('OBSERVED_PROPS');
  });

  it('dispose 顺序：quit → 等 → kill → taskkill /F /T', () => {
    const i1 = src.indexOf("['quit']");
    const i2 = src.indexOf('proc.kill()');
    const i3 = src.indexOf("'taskkill'");
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(src).toMatch(/'\/F',\s*'\/T',\s*'\/PID'/);
    expect(src).toMatch(/await sleep\(600\)/);
  });

  it('getTracks 区分 video/audio/sub 并按视频分辨率降序', () => {
    // 实现用的是白名单排除法：`if (type !== 'video' && type !== 'audio' && type !== 'sub') continue`
    expect(src).toMatch(/type\s*!==\s*'video'/);
    expect(src).toMatch(/type\s*!==\s*'audio'/);
    expect(src).toMatch(/type\s*!==\s*'sub'/);
    expect(src).toMatch(/b\.height - a\.height/);
  });

  it('setTrack 用 vid/aid/sid 属性名', () => {
    expect(src).toMatch(/'vid'/);
    expect(src).toMatch(/'aid'/);
    expect(src).toMatch(/'sid'/);
  });
});
