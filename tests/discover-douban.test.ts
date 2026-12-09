/**
 * L1 单测：**发现大厅的豆瓣解析 / 排序 / 去重 / 缓存 / 海报归一**。
 *
 * 夹具全部是**真实接口响应片段**（`tools/_probe-douban.cjs` 实测抓的），
 * 不是凭空造的假数据 —— 这样解析器的字段名/类型假设才真的被验证过。
 */
import { describe, it, expect } from 'vitest';
import {
  cacheFresh, categoryType, isDoubanImage, mergeUnique, normalizePoster,
  parseChartTopList, parseSearchSubjects, parseSubjectAbstract, parseSuggest,
  sortItems, yearOf, CATEGORY_TAG, CHART_TYPE, DISCOVER_CACHE_TTL_MS,
} from '../src/main/discover/types';

/* ---------------- 真实响应片段 ---------------- */

const SEARCH_SUBJECTS = `{"subjects":[
  {"id":"37154591","title":"浪浪山小妖怪","rate":"7.6",
   "url":"https://movie.douban.com/subject/37154591/",
   "cover":"https://img2.doubanio.com/view/photo/s_ratio_poster/public/p2937582871.jpg",
   "cover_x":6000,"cover_y":8888,"is_new":false,"playable":false,"episodes_info":""},
  {"id":"37168181","title":"峰洄","rate":"8.0",
   "url":"https://movie.douban.com/subject/37168181/",
   "cover":"https://img9.doubanio.com/view/photo/s_ratio_poster/public/p2935830446.jpg",
   "cover_x":1080,"cover_y":1920,"is_new":false,"playable":false,"episodes_info":""}
]}`;

const CHART_TOP = `[
  {"id":"1292052","title":"肖申克的救赎","is_playable":true,"cover_url":"https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2936346968.jpg",
   "url":"https://movie.douban.com/subject/1292052/","actors":["蒂姆·罗宾斯","摩根·弗里曼"],
   "release_date":"2026-08-28","regions":["美国"],"types":["犯罪","剧情"],
   "score":"9.7","vote_count":3371885,"rank":1},
  {"id":"1291546","title":"霸王别姬","is_playable":true,"cover_url":"https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2911205318.jpg",
   "url":"https://movie.douban.com/subject/1291546/","actors":["张国荣"],
   "release_date":"1993-01-01","regions":["中国大陆","中国香港"],"types":["剧情","爱情"],
   "score":"9.6","vote_count":2000000,"rank":2}
]`;

const SUGGEST = `[
  {"title":"流浪地球","img":"https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2545472803.jpg",
   "sub_title":"流浪地球","year":"2019","episode":"",
   "url":"https://movie.douban.com/subject/26266893/?suggest=%E6%B5%81%E6%B5%AA%E5%9C%B0%E7%90%83",
   "id":"26266893","type":"movie"},
  {"title":"流浪地球2","img":"https://img9.doubanio.com/view/photo/s_ratio_poster/public/p2916835424.jpg",
   "sub_title":"流浪地球2","year":"2023","episode":"",
   "url":"https://movie.douban.com/subject/35267208/?suggest=x","id":"35267208","type":"movie"}
]`;

const ABSTRACT = `{"r":0,"subject":{"id":"1292052","subtype":"Movie",
  "title":"肖申克的救赎 The Shawshank Redemption（1994)","release_year":"1994",
  "url":"https://movie.douban.com/subject/1292052/","blacklisted":"available",
  "actors":["蒂姆·罗宾斯","摩根·弗里曼","鲍勃·冈顿"],"directors":["弗兰克·德拉邦特"],
  "types":["犯罪","剧情"],"playable":true,"rate":"9.7","star":5.0,
  "duration":"142分钟","region":"美国",
  "short_comment":{"content":"恐惧让你沦为囚犯，希望让你重获自由。","author":"如小果"},
  "episodes_count":"","is_tv":false}}`;

/* ============================================================ */

describe('豆瓣解析：search_subjects', () => {
  it('解析出 id / 标题 / 评分 / 海报 / 详情页', () => {
    const list = parseSearchSubjects(JSON.parse(SEARCH_SUBJECTS));
    expect(list).toHaveLength(2);
    const a = list[0]!;
    expect(a.id).toBe('37154591');
    expect(a.title).toBe('浪浪山小妖怪');
    expect(a.score).toBe(7.6);
    expect(a.poster).toContain('p2937582871.jpg');
    expect(a.url).toBe('https://movie.douban.com/subject/37154591/');
  });

  it('「暂无评分」（空 rate）解析成 0，而不是 NaN 或假分数', () => {
    const list = parseSearchSubjects({ subjects: [{ id: '1', title: 'X', rate: '', cover: '' }] });
    expect(list[0]!.score).toBe(0);
  });

  it('缺 id 或空标题的条目被丢弃（否则界面会出现无主可点的空白卡）', () => {
    const list = parseSearchSubjects({ subjects: [
      { id: '', title: 'A' }, { id: '2', title: '' }, { id: '3', title: '好片' },
    ] });
    expect(list).toHaveLength(1);
    expect(list[0]!.title).toBe('好片');
  });

  it('响应不是对象/没有 subjects 时返回空数组而不是抛异常', () => {
    expect(parseSearchSubjects(null)).toEqual([]);
    expect(parseSearchSubjects('oops')).toEqual([]);
    expect(parseSearchSubjects({})).toEqual([]);
  });
});

describe('豆瓣解析：chart/top_list', () => {
  it('字段最全：region / genres / votes / actors 都拿到', () => {
    const list = parseChartTopList(JSON.parse(CHART_TOP));
    expect(list).toHaveLength(2);
    const a = list[0]!;
    expect(a.title).toBe('肖申克的救赎');
    expect(a.score).toBe(9.7);
    expect(a.votes).toBe(3371885);
    expect(a.region).toBe('美国');
    expect(a.genres).toEqual(['犯罪', '剧情']);
    expect(a.actors).toContain('蒂姆·罗宾斯');
    /** 榜单的 `release_date` 是本机测试期的上映日，年份照样能抠出来 */
    expect(a.year).toMatch(/^\d{4}$/);
  });

  it('多地区用 ` / ` 连接，不会粘成一坨', () => {
    const list = parseChartTopList(JSON.parse(CHART_TOP));
    expect(list[1]!.region).toBe('中国大陆 / 中国香港');
  });

  it('非数组输入返回空数组', () => {
    expect(parseChartTopList({})).toEqual([]);
    expect(parseChartTopList(null)).toEqual([]);
  });
});

describe('豆瓣解析：subject_suggest', () => {
  it('url 用 id 重建（丢掉 `?suggest=` 查询串）', () => {
    const list = parseSuggest(JSON.parse(SUGGEST));
    expect(list).toHaveLength(2);
    expect(list[0]!.url).toBe('https://movie.douban.com/subject/26266893/');
    expect(list[0]!.year).toBe('2019');
    expect(list[0]!.poster).toContain('p2545472803');
  });
});

describe('豆瓣解析：subject_abstract（详情）', () => {
  it('导演 / 主演 / 地区 / 时长 / 短评 / 类型全部解出', () => {
    const d = parseSubjectAbstract(JSON.parse(ABSTRACT), 'https://x/p.jpg');
    expect(d).not.toBeNull();
    expect(d!.id).toBe('1292052');
    expect(d!.score).toBe(9.7);
    expect(d!.year).toBe('1994');
    expect(d!.region).toBe('美国');
    expect(d!.duration).toBe('142分钟');
    expect(d!.directors).toEqual(['弗兰克·德拉邦特']);
    expect(d!.actors).toHaveLength(3);
    expect(d!.genres).toEqual(['犯罪', '剧情']);
    expect(d!.quote).toContain('恐惧让你沦为囚犯');
    expect(d!.poster).toBe('https://x/p.jpg');
  });

  it('没有 subject 时返回 null（界面据此保留列表已有字段）', () => {
    expect(parseSubjectAbstract({})).toBeNull();
    expect(parseSubjectAbstract(null)).toBeNull();
  });
});

describe('排序', () => {
  const items = [
    { id: 'a', title: 'A', score: 0, votes: 0, year: '2010', region: '', genres: [], poster: '', url: '', actors: [] },
    { id: 'b', title: 'B', score: 9.1, votes: 100, year: '2020', region: '', genres: [], poster: '', url: '', actors: [] },
    { id: 'c', title: 'C', score: 7.5, votes: 5000, year: '2015', region: '', genres: [], poster: '', url: '', actors: [] },
  ];

  it('热度：票数优先，票数相同再比评分', () => {
    expect(sortItems(items, 'hot').map((x) => x.id)).toEqual(['c', 'b', 'a']);
  });

  it('评分：高到低，**无评分沉底**（不能冒充低分）', () => {
    expect(sortItems(items, 'score').map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });

  it('最新：年份高到低', () => {
    expect(sortItems(items, 'new').map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });

  it('排序不改原数组', () => {
    const before = items.map((x) => x.id).join(',');
    sortItems(items, 'score');
    expect(items.map((x) => x.id).join(',')).toBe(before);
  });
});

describe('去重合并', () => {
  it('同 id 只保留先到的那条', () => {
    const a = [{ id: '1', title: 'A' }] as never[];
    const b = [{ id: '1', title: 'A2' }, { id: '2', title: 'B' }] as never[];
    const m = mergeUnique(a, b);
    expect(m).toHaveLength(2);
    expect(m[0]!.title).toBe('A');
  });
});

describe('缓存判定', () => {
  it('30 分钟内算新鲜', () => {
    const now = 1_000_000_000;
    expect(cacheFresh({ at: now - 1000, value: 1 }, now)).toBe(true);
    expect(cacheFresh({ at: now - DISCOVER_CACHE_TTL_MS + 1, value: 1 }, now)).toBe(true);
  });

  it('超过 30 分钟失效', () => {
    const now = 1_000_000_000;
    expect(cacheFresh({ at: now - DISCOVER_CACHE_TTL_MS, value: 1 }, now)).toBe(false);
    expect(cacheFresh({ at: now - DISCOVER_CACHE_TTL_MS - 1, value: 1 }, now)).toBe(false);
  });

  it('没有条目一律失效', () => {
    expect(cacheFresh(undefined, Date.now())).toBe(false);
  });
});

describe('海报地址归一', () => {
  it('l/m/s_ratio 统一到 s_ratio（2:3 竖版，网格不变形）', () => {
    expect(normalizePoster('https://img3.doubanio.com/view/photo/l_ratio_poster/public/x.jpg'))
      .toContain('/s_ratio_poster/');
    expect(normalizePoster('https://img3.doubanio.com/view/photo/m_ratio_poster/public/x.jpg'))
      .toContain('/s_ratio_poster/');
  });

  it('http 升级到 https', () => {
    expect(normalizePoster('http://img3.doubanio.com/a.jpg')).toMatch(/^https:\/\//);
  });

  it('空串返回空串（界面据此走降级封面）', () => {
    expect(normalizePoster('   ')).toBe('');
  });

  it('识别豆瓣图床（决定是否走主进程代理）', () => {
    expect(isDoubanImage('https://img3.doubanio.com/view/photo/s_ratio_poster/public/x.jpg')).toBe(true);
    expect(isDoubanImage('https://movie.douban.com/x.jpg')).toBe(true);
    expect(isDoubanImage('https://evil.example.com/x.jpg')).toBe(false);
    expect(isDoubanImage('not-a-url')).toBe(false);
  });
});

describe('分类 → 豆瓣参数映射', () => {
  it('综艺走 tv 类型（实测 movie 也有数据，但剧集更准）', () => {
    expect(categoryType('show')).toBe('tv');
  });

  it('动漫固定 movie 类型（实测 tv/动画 是 0 条）', () => {
    expect(categoryType('anime')).toBe('movie');
    expect(CATEGORY_TAG.anime).toBe('动画');
  });

  it('豆瓣高分走榜单接口，数字码存在', () => {
    expect(CHART_TYPE.movie).toBe(11);
    expect(CHART_TYPE.tv).toBe(32);
    expect(CHART_TYPE.anime).toBe(25);
  });

  it('五个分类标签都非空', () => {
    for (const v of Object.values(CATEGORY_TAG)) expect(v.length).toBeGreaterThan(0);
  });
});

describe('年份提取', () => {
  it('从 release_date / 标题括号 / episodes_info 里抠 4 位年份', () => {
    expect(yearOf('2026-08-28')).toBe('2026');
    expect(yearOf('影片名（1994)')).toBe('1994');
    expect(yearOf('')).toBe('');
    expect(yearOf(undefined, null, 'x 2001 y')).toBe('2001');
  });
});
