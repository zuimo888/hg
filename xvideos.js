/**
 * XVideos —— HPP 1.0 单文件数据源插件
 *
 * 站点：https://www.xvideos.com/
 * 已核实的接口（2026-11-29 实测，见 VERIFY.md）：
 *   首页        GET /                                  → div.thumb-block[data-eid]
 *   分类        GET /c/<Slug-Id>[/<page>]              → 同上
 *   分类排序    GET /c/s:<sort>/<Slug-Id>              → 同上
 *   分类筛选    GET /c/s:<sort>/m:<date>/d:<dur>/q:<q>/<Slug-Id>
 *   标签        GET /tags/<tag>[/<page>]               → 同上
 *   搜索        GET /?k=<query>&sort=&datef=&durf=&quality=&p=<page>
 *   详情        GET /video.<eid>/<slug|任意占位>       → html5player.setVideo* + JSON-LD
 *   播放链      setVideoHLS / setVideoUrlHigh / setVideoUrlLow
 *
 * 身份：作品 id 使用站点的不透明 eid（如 "ikucttha92f"），不带 slug。
 * 详情页的 slug 段被上游忽略并 302 到规范地址，因此用固定占位段即可取到同一作品。
 */

const BASE = 'https://www.xvideos.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SLUG_PLACEHOLDER = 'v';

export const meta = {
  id: 'xvideos.hpp',
  name: 'XVideos',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  description: 'XVideos 数据源：首页推荐、38 个分类、标签、搜索、详情与播放解析（HLS / MP4）。',
  homepage: 'https://www.xvideos.com/',
  linkDomains: ['www.xvideos.com', 'xvideos.com'],
  defaultHeaders: {
    Referer: BASE + '/',
    'User-Agent': UA,
    'Accept-Language': 'en-US,en;q=0.9',
  },
  timeouts: { read: 25, playback: 45 },
  settings: [
    {
      key: 'preferHls',
      type: 'switch',
      label: '优先 HLS（含 1080p 变体）',
      description: '关闭后只用站点直出的 MP4（最高 360p）。',
      default: true,
    },
    {
      key: 'homeRows',
      type: 'number',
      label: '首页分类行数',
      description: '首页除推荐外再抓几行分类内容，0 表示只要推荐。',
      default: 3,
      min: 0,
      max: 6,
    },
  ],
};

/* ---------------------------------------------------------------- 工具 */

const REQ_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

function upstreamError(status) {
  return new Error('HTTP ' + status);
}

async function fetchText(hg, ctx, path, query) {
  const res = await hg.http.fetch({
    url: path.startsWith('http') ? path : BASE + path,
    headers: REQ_HEADERS,
    query,
    responseType: 'text',
    timeoutMs: 20000,
    redirect: 'follow',
    signal: ctx && ctx.signal,
  });
  if (res.status === 404) throw new hg.PluginError('NOT_FOUND', '上游没有这个页面');
  if (res.status === 429) throw new hg.PluginError('RATE_LIMITED', '上游限流', { retryAfterSec: 30 });
  if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', '上游返回 ' + res.status, { retryable: res.status >= 500 });
  return res.data;
}

function absUrl(u) {
  if (!u) return undefined;
  const s = String(u).trim();
  if (!s) return undefined;
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('/')) return BASE + s;
  return s;
}

function clip(text, max) {
  if (typeof text !== 'string') return undefined;
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max) : t;
}

function parseDurationSec(text) {
  if (!text) return undefined;
  const t = String(text).toLowerCase();
  let total = 0;
  let hit = false;
  const h = t.match(/(\d+)\s*h/);
  if (h) { total += Number(h[1]) * 3600; hit = true; }
  const m = t.match(/(\d+)\s*min/);
  if (m) { total += Number(m[1]) * 60; hit = true; }
  const s = t.match(/(\d+)\s*sec/);
  if (s) { total += Number(s[1]); hit = true; }
  return hit && total > 0 ? total : undefined;
}

function parseCount(text) {
  if (!text) return undefined;
  const m = String(text).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([kKmMbB])?/);
  if (!m) return undefined;
  let n = Number(m[1]);
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'k') n *= 1e3;
  else if (unit === 'm') n *= 1e6;
  else if (unit === 'b') n *= 1e9;
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

function mediaTypeFor(durationSec) {
  if (typeof durationSec !== 'number') return 'other';
  return durationSec >= 600 ? 'movie' : 'short';
}

/**
 * 卡片有两种形态，都要认：
 *   列表页  <div data-eid="…" class="frame-block thumb-block"> + <p class="title"><a title="…">
 *   最佳影片 <div id="video-thumb-…" class="thumb-block video" data-video='{"id":"…"}'> + <div class="title" title="…">
 * 频道卡片（thumb-block-profile）没有 video 链接，会被丢弃。
 */
function cardEid(node) {
  const direct = node.attr('data-eid');
  if (direct) return direct;
  const payload = node.attr('data-video');
  if (payload) {
    try {
      const parsed = JSON.parse(payload);
      if (parsed && parsed.id) return String(parsed.id);
    } catch (err) {
      /* 解析失败继续尝试 id 属性 */
    }
  }
  const id = node.attr('id') || '';
  const m = id.match(/^video-thumb-([A-Za-z0-9]+)$/);
  return m ? m[1] : null;
}

/** 从卡片节点读出一个 MediaItem；识别不了就返回 null。 */
function cardToItem(node) {
  const eid = cardEid(node);
  if (!eid) return null;

  const titleBox = node.first('p.title') || node.first('div.title');
  const titleLink = (titleBox && titleBox.first('a')) || node.first('a[href^="/video."]');
  if (!titleLink) return null;
  const rawTitle = (titleBox && titleBox.attr('title')) || titleLink.attr('title') || titleLink.text() || '';
  const title = clip(rawTitle, 200);
  if (!title) return null;

  const img = node.first('img[data-src]') || node.first('img');
  const cover = img ? absUrl(img.attr('data-src') || img.attr('src')) : undefined;

  const durNode = node.first('span.duration');
  const durationSec = parseDurationSec(durNode ? durNode.text() : '');

  const hdNode = node.first('span.video-hd-mark');
  const badge = hdNode ? clip(hdNode.text(), 8) : undefined;

  const metaNode = node.first('p.metadata') || node.first('div.video-metadata');
  const metaText = metaNode ? metaNode.text() : '';
  const views = /views?/i.test(metaText) ? parseCount((metaText.match(/([\d.,]+\s*[kKmMbB]?)\s*views?/i) || [])[1]) : undefined;

  const authorLink = metaNode ? metaNode.first('a') : null;
  const authorName = authorLink ? clip(authorLink.text(), 200) : undefined;
  const authorHref = authorLink ? authorLink.attr('href') : null;

  const item = {
    id: eid,
    title,
    type: mediaTypeFor(durationSec),
    entryEpisodeId: 'main',
  };
  if (cover) { item.cover = cover; item.backdrop = cover; }
  if (durationSec) item.durationSec = durationSec;
  if (badge) item.badge = badge;
  if (views) item.stats = { plays: views };
  if (authorName && authorHref && authorHref.startsWith('/')) {
    item.author = { id: authorHref.slice(1), name: authorName };
  }
  return item;
}

function hasNextPage(root) {
  // 列表页把 next 写成 <a class="no-page next-page">，
  // /best/<月份> 页写的是 <a class="dir next">Next</a>；末页两者都没有。
  return root.select('a.next-page').length > 0
    || root.select('li.next-page').length > 0
    || root.select('a.dir.next').length > 0;
}

function parseListing(hg, html, limit) {
  const root = hg.html.parse(html);
  const nodes = root.select('div.thumb-block');
  const items = [];
  const seen = new Set();
  const max = Math.min(typeof limit === 'number' && limit > 0 ? limit : 100, 100);
  for (const node of nodes) {
    if (items.length >= max) break;
    const item = cardToItem(node);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return { items, next: hasNextPage(root) ? '1' : null, root };
}

/** 列表统一出口：负责把页码游标换算成 next。 */
function pageResult(hg, html, page, limit) {
  const { items, root } = parseListing(hg, html, limit);
  const more = hasNextPage(root);
  return { items, next: more && items.length > 0 ? String(page + 1) : null };
}

/**
 * 分类中文名。键是站点的分类 id（Slug-数字），命中就覆盖站点的英文标签；
 * 没命中的保留站点原文，站点新增分类不会因此消失。
 */
const CATEGORY_LABELS = {
  'AI-239': 'AI 生成',
  'Amateur-65': '素人',
  'Anal-12': '肛交',
  'Arab-159': '阿拉伯',
  'Asian_Woman-32': '亚洲女性',
  'ASMR-229': 'ASMR 音声',
  'Ass-14': '臀部',
  'bbw-51': '丰腴（BBW）',
  'Bi_Sexual-62': '双性恋',
  'Big_Ass-24': '巨臀',
  'Big_Cock-34': '巨根',
  'Big_Tits-23': '大胸',
  'Black_Woman-30': '黑人女性',
  'Blonde-20': '金发',
  'Blowjob-15': '口交',
  'Brunette-25': '褐发',
  'Cam_Porn-58': '摄像头',
  'Creampie-40': '内射',
  'Cuckold-237': '绿帽',
  'Cumshot-18': '颜射',
  'Femdom-235': '女支配',
  'Fisting-165': '拳交',
  'Fucked_Up_Family-81': '家庭题材',
  'Gangbang-69': '群交',
  'Gapes-167': '扩肛',
  'Indian-89': '印度',
  'Interracial-27': '跨种族',
  'Latina-16': '拉丁',
  'Lesbian-26': '女同',
  'Lingerie-83': '内衣',
  'Mature-38': '成熟',
  'Milf-19': '熟女',
  'Oiled-22': '涂油',
  'Redhead-31': '红发',
  'Solo_and_Masturbation-33': '自慰',
  'Squirting-56': '潮吹',
  'Stockings-28': '丝袜',
  'Teen-13': '青春少女',
};

/** 最佳影片：站点的 /best/<YYYY-MM> 月度精选。id 用 best: 前缀与普通分类区分。 */
/**
 * 最佳影片：站点的 /best/<YYYY-MM> 月度精选。
 * 分类树里只有「最佳影片」一个大分类，月份是它的子分类（HPP 允许两层）。
 * 父分类 id 是 best，子分类 id 是 best:<YYYY-MM>。
 */
const BEST_PARENT_ID = 'best';
const BEST_PREFIX = 'best:';
const BEST_DEFAULT_MONTH = '2026-10';
const BEST_MAX_MONTHS = 12;

/** 子分类标签：2026-10 → 2026年10月 */
function monthLabel(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  return m[1] + '年' + Number(m[2]) + '月';
}

function parseCategories(hg, html) {
  const root = hg.html.parse(html);
  const links = root.select('a[href^="/c/"]');
  const out = [];
  const seen = new Set();
  for (const a of links) {
    const href = a.attr('href') || '';
    const id = href.slice(3).replace(/\/+$/, '');
    if (!id || id.includes('/') || id.includes(':') || seen.has(id)) continue;
    seen.add(id);
    const fallback = clip(a.text(), 200) || id.replace(/-\d+$/, '').replace(/_/g, ' ');
    out.push({ id, label: CATEGORY_LABELS[id] || fallback });
  }
  return out;
}

/** 从 /best 页面收集可用的月份（倒序，最新在前）。 */
function parseBestMonths(hg, html) {
  const root = hg.html.parse(html);
  const out = [];
  const seen = new Set();
  for (const a of root.select('a[href^="/best/"]')) {
    const href = a.attr('href') || '';
    const m = href.match(/^\/best\/(\d{4}-\d{2})$/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push(m[1]);
  }
  return out;
}

const SORT_PREFIX = {
  relevance: '',
  uploaddate: 's:uploaddate',
  rating: 's:rating',
  length: 's:length',
  views: 's:views',
};

const DATE_PREFIX = {
  all: '',
  today: 'm:today',
  week: 'm:week',
  month: 'm:month',
  '3month': 'm:3month',
  '6month': 'm:6month',
};

const DURATION_PREFIX = {
  allduration: '',
  '1-3min': 'd:1-3min',
  '3-10min': 'd:3-10min',
  '10-20min': 'd:10-20min',
  '20min_more': 'd:20min_more',
};

const QUALITY_PREFIX = {
  all: '',
  hd: 'q:hd',
  '1080P': 'q:1080P',
};

function firstValue(filters, key) {
  if (!filters) return undefined;
  const v = filters[key];
  if (Array.isArray(v)) return v.length ? String(v[0]) : undefined;
  if (typeof v === 'string' && v) return v;
  return undefined;
}

function categoryPath(categoryId, page, filters, sort, bestMonth) {
  // 最佳影片：/best/<YYYY-MM>[/<页码>]，页码 0 基、路径式（?p= 无效）。
  // 实测 2026-10 有 112 页，每页 27 条；父分类落到最新月份。
  const bestSuffix = page > 0 ? '/' + page : '';
  if (categoryId === BEST_PARENT_ID) {
    return '/best/' + (bestMonth || BEST_DEFAULT_MONTH) + bestSuffix;
  }
  if (String(categoryId).indexOf(BEST_PREFIX) === 0) {
    const month = String(categoryId).slice(BEST_PREFIX.length) || BEST_DEFAULT_MONTH;
    return '/best/' + month + bestSuffix;
  }
  const parts = [];
  const s = SORT_PREFIX[sort || 'relevance'];
  if (s) parts.push(s);
  const m = DATE_PREFIX[firstValue(filters, 'date') || 'all'];
  if (m) parts.push(m);
  const d = DURATION_PREFIX[firstValue(filters, 'duration') || 'allduration'];
  if (d) parts.push(d);
  const q = QUALITY_PREFIX[firstValue(filters, 'quality') || 'all'];
  if (q) parts.push(q);
  const prefix = parts.length ? parts.join('/') + '/' : '';
  const suffix = page > 0 ? '/' + page : '';
  return '/c/' + prefix + categoryId + suffix;
}

function normalizeEid(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  if (s.startsWith('video.')) return s.slice(6).split('/')[0].split('?')[0] || null;
  if (s.includes('/')) return s.split('/')[0].split('?')[0] || null;
  if (s.startsWith('http')) {
    const m = s.match(/\/video\.([A-Za-z0-9]+)/);
    return m ? m[1] : null;
  }
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(s)) return null;
  return s;
}

/** 在 HTML 里扫描 JSON 数组字面量，返回解析结果；扫描失败返回 null。 */
function sliceJsonArray(text, startBracket) {
  let depth = 0;
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let i = startBracket; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(startBracket, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseRelated(html) {
  const at = html.indexOf('var video_related=');
  if (at < 0) return [];
  const bracket = html.indexOf('[', at);
  if (bracket < 0) return [];
  const rows = sliceJsonArray(html, bracket);
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || !row.eid) continue;
    const title = clip(row.tf || row.t || '', 200);
    if (!title) continue;
    const item = { id: String(row.eid), title, type: 'other' };
    const img = absUrl(row.i || row.ip || row.il);
    if (img) { item.cover = img; item.backdrop = img; }
    if (row.d) {
      const sec = parseDurationSec(String(row.d));
      if (sec) item.durationSec = sec;
    }
    out.push(item);
    if (out.length >= 20) break;
  }
  return out;
}

function expiresAtFromUrl(url) {
  const m = /,(\d{10})(?:[\/?&]|$)/.exec(url || '');
  if (!m) return undefined;
  const sec = Number(m[1]);
  if (!Number.isFinite(sec) || sec < 1e9) return undefined;
  return sec * 1000;
}

function heightFromUrl(url) {
  const m = /video_(\d+)p\.mp4/.exec(url || '');
  return m ? Number(m[1]) : undefined;
}

function extractStreams(hg, html, params) {
  const preferHls = hg.settings.get('preferHls') !== false;
  const formats = (hg.env && hg.env.media && hg.env.media.formats) || [];
  const hlsOk = formats.indexOf('hls') >= 0;

  const hlsUrl = (html.match(/setVideoHLS\('([^']+)'\)/) || [])[1];
  const highUrl = (html.match(/setVideoUrlHigh\('([^']+)'\)/) || [])[1];
  const lowUrl = (html.match(/setVideoUrlLow\('([^']+)'\)/) || [])[1];

  const maxHeight = typeof params.maxHeight === 'number' ? params.maxHeight : undefined;
  const streams = [];

  if (preferHls && hlsOk && hlsUrl) {
    streams.push({
      url: absUrl(hlsUrl),
      kind: 'media',
      format: 'hls',
      label: 'HLS（自适应）',
      codec: 'h264',
      serverId: 'hls',
    });
  }
  const mp4s = [
    { url: highUrl, label: 'MP4 高' },
    { url: lowUrl, label: 'MP4 低' },
  ];
  for (const entry of mp4s) {
    if (!entry.url) continue;
    const url = absUrl(entry.url);
    const height = heightFromUrl(url);
    if (maxHeight && height && height > maxHeight) continue;
    const stream = { url, kind: 'media', format: 'progressive', codec: 'h264', serverId: 'mp4' };
    if (height) { stream.height = height; stream.label = height + 'p'; }
    else stream.label = entry.label;
    streams.push(stream);
  }

  let expiresAt;
  for (const s of streams) {
    const e = expiresAtFromUrl(s.url);
    if (e && (expiresAt === undefined || e < expiresAt)) expiresAt = e;
  }
  return { streams, expiresAt };
}

function parseDetail(hg, eid, html) {
  const root = hg.html.parse(html);

  let ld = null;
  const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (ldMatch) {
    try { ld = JSON.parse(ldMatch[1]); } catch { ld = null; }
  }

  const og = (prop) => {
    const m = html.match(new RegExp('<meta property="og:' + prop + '" content="([^"]*)"'));
    return m ? m[1] : undefined;
  };

  const title = clip(og('title') || (ld && ld.name) || '', 200) || 'XVideos ' + eid;
  const durationSec = Number(og('duration') || 0) || parseDurationSec(ld && ld.duration ? isoDuration(ld.duration) : '') || undefined;
  const cover = absUrl(og('image') || (ld && ld.thumbnailUrl && ld.thumbnailUrl[0]));
  const thumb169 = absUrl((html.match(/setThumbUrl169\('([^']+)'\)/) || [])[1]);
  const descRaw = (ld && ld.description) || og('description') || '';
  const description = clip(descRaw, 5000);

  const tags = [];
  for (const node of root.select('.video-tags-list a.is-keyword')) {
    const t = clip(node.text(), 30);
    if (t && tags.indexOf(t) < 0 && tags.length < 20) tags.push(t);
  }

  const uploaderLink = root.first('li.main-uploader a');
  let author;
  if (uploaderLink) {
    const href = uploaderLink.attr('href') || '';
    const name = clip(uploaderLink.text(), 200);
    if (name) {
      author = { id: href.startsWith('/') ? href.slice(1) : name, name };
    }
  }

  const viewsNode = root.first('#v-views strong');
  const plays = parseCount(viewsNode ? viewsNode.text() : '');
  const likesNode = root.first('.rating-good-nbr');
  const likes = parseCount(likesNode ? likesNode.text() : '');
  const stats = {};
  if (plays) stats.plays = plays;
  if (likes) stats.likes = likes;

  let publishedAt;
  if (ld && ld.uploadDate) {
    const t = Date.parse(ld.uploadDate);
    if (Number.isFinite(t)) publishedAt = t;
  }

  const item = { id: eid, title, type: mediaTypeFor(durationSec), entryEpisodeId: 'main' };
  if (cover) item.cover = cover;
  if (thumb169 || cover) item.backdrop = thumb169 || cover;
  if (description) item.description = description;
  if (tags.length) item.tags = tags;
  if (durationSec) item.durationSec = durationSec;
  if (Object.keys(stats).length) item.stats = stats;
  if (author) item.author = author;
  if (publishedAt) item.publishedAt = publishedAt;

  const episode = { id: 'main', index: 1, label: '正片', title };
  if (durationSec) episode.durationSec = durationSec;
  if (cover) episode.thumbnail = cover;

  const related = parseRelated(html);
  return {
    ...item,
    playlists: [{ id: 'main', label: '正片', kind: 'main', episodes: [episode] }],
    related: related.length ? related : undefined,
  };
}

function isoDuration(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(String(iso || ''));
  if (!m) return '';
  const parts = [];
  if (m[1]) parts.push(m[1] + ' h');
  if (m[2]) parts.push(m[2] + ' min');
  if (m[3]) parts.push(m[3] + ' sec');
  return parts.join(' ');
}

/* ---------------------------------------------------------------- 插件 */

export default function (hg) {
  const streamCacheKey = (eid) => 's:' + eid;
  const CATS_KEY = 'cats:v2';
  const BEST_KEY = 'best:v1';

  async function loadCategories(ctx) {
    const cached = await hg.storage.get(CATS_KEY);
    if (cached && Array.isArray(cached.list) && cached.list.length && Date.now() - cached.at < 7 * 864e5) {
      return cached.list;
    }
    const html = await fetchText(hg, ctx, '/');
    const list = parseCategories(hg, html);
    if (!list.length) throw new hg.PluginError('UPSTREAM_CHANGED', '分类导航解析不到条目');
    try {
      await hg.storage.set(CATS_KEY, { at: Date.now(), list }, { ttlSec: 7 * 86400 });
    } catch (err) {
      hg.log.warn('分类缓存写入失败', String(err && err.message));
    }
    return list;
  }

  /** 最佳影片的月份列表；抓不到就用内置的 2026-10 兜底。 */
  async function loadBestMonths(ctx) {
    const cached = await hg.storage.get(BEST_KEY);
    if (cached && Array.isArray(cached.months) && cached.months.length && Date.now() - cached.at < 864e5) {
      return cached.months;
    }
    let months = [];
    try {
      const html = await fetchText(hg, ctx, '/best');
      months = parseBestMonths(hg, html).slice(0, BEST_MAX_MONTHS);
    } catch (err) {
      hg.log.warn('最佳影片月份抓取失败', String(err && err.message));
    }
    if (!months.length) months = [BEST_DEFAULT_MONTH];
    try {
      await hg.storage.set(BEST_KEY, { at: Date.now(), months }, { ttlSec: 86400 });
    } catch (err) {
      hg.log.warn('最佳影片缓存写入失败', String(err && err.message));
    }
    return months;
  }

  async function videoPage(ctx, eid) {
    const html = await fetchText(hg, ctx, '/video.' + eid + '/' + SLUG_PLACEHOLDER);
    if (html.indexOf('setVideoUrlHigh') < 0 && html.indexOf('setVideoHLS') < 0) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '详情页里没有播放器数据');
    }
    return html;
  }

  return {
    home: {
      async getSections(params, ctx) {
        const html = await fetchText(hg, ctx, '/');
        const root = hg.html.parse(html);
        const nodes = root.select('div.thumb-block');
        const items = [];
        const seen = new Set();
        for (const node of nodes) {
          const item = cardToItem(node);
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
          if (items.length >= 40) break;
        }
        const sections = [{ id: 'featured', title: '推荐', layout: 'grid', imageAspect: 'landscape', items }];

        const rows = Math.max(0, Math.min(6, Number(hg.settings.get('homeRows') == null ? 3 : hg.settings.get('homeRows'))));
        if (rows > 0) {
          const cats = parseCategories(hg, html).slice(0, rows);
          const pages = await Promise.all(cats.map((c) => fetchText(hg, ctx, '/c/' + c.id).then(
            (body) => ({ cat: c, body }),
            (err) => { hg.log.warn('分类行加载失败 ' + c.id, String(err && err.message)); return null; },
          )));
          for (const page of pages) {
            if (!page) continue;
            const list = parseListing(hg, page.body, 24);
            if (!list.items.length) continue;
            sections.push({
              id: 'cat:' + page.cat.id,
              title: page.cat.label,
              layout: 'row',
              imageAspect: 'landscape',
              items: list.items,
            });
          }
        }
        return { items: sections, next: null };
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const list = await loadCategories(ctx);
        const months = await loadBestMonths(ctx);
        // 只有一个大分类「最佳影片」，月份是它的子分类
        const best = {
          id: BEST_PARENT_ID,
          label: '最佳影片',
          children: months.map((month) => ({
            id: BEST_PREFIX + month,
            label: monthLabel(month),
          })),
          sorts: [],
        };
        const normal = list.map((c) => ({
          id: c.id,
          label: c.label,
          filters: [
            { id: 'date', label: '时间', options: DATE_OPTIONS },
            { id: 'duration', label: '时长', options: DURATION_OPTIONS },
            { id: 'quality', label: '清晰度', options: QUALITY_OPTIONS },
          ],
          sorts: SORTS,
        }));
        return [best].concat(normal);
      },
      async list(params, ctx) {
        const page = params.cursor ? Math.max(0, parseInt(params.cursor, 10) || 0) : 0;
        const categoryId = params.categoryId;
        let bestMonth;
        if (categoryId === BEST_PARENT_ID) {
          const months = await loadBestMonths(ctx);
          bestMonth = months[0] || BEST_DEFAULT_MONTH;
        }
        const path = categoryPath(categoryId, page, params.filters, params.sort, bestMonth);
        const html = await fetchText(hg, ctx, path);
        return pageResult(hg, html, page, params.limit);
      },
    },

    search: {
      async search(params, ctx) {
        const query = String(params.query || '').trim();
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '请输入搜索词');
        const page = params.cursor ? Math.max(0, parseInt(params.cursor, 10) || 0) : 0;
        const query2 = { k: query };
        const sort = firstValue(params.filters, 'sort');
        const date = firstValue(params.filters, 'date');
        const dur = firstValue(params.filters, 'duration');
        const quality = firstValue(params.filters, 'quality');
        if (sort || date || dur || quality) query2.sort = sort || 'relevance';
        if (date) query2.datef = date;
        if (dur) query2.durf = dur;
        if (quality) query2.quality = quality;
        if (page > 0) query2.p = page;
        const html = await fetchText(hg, ctx, '/', query2);
        return pageResult(hg, html, page, params.limit);
      },
      async getFilters() {
        return [
          { id: 'sort', label: '排序', options: SORTS },
          { id: 'date', label: '时间', options: DATE_OPTIONS },
          { id: 'duration', label: '时长', options: DURATION_OPTIONS },
          { id: 'quality', label: '清晰度', options: QUALITY_OPTIONS },
        ];
      },
    },

    media: {
      async getDetail(params, ctx) {
        const eid = normalizeEid(params.id);
        if (!eid) throw new hg.PluginError('INVALID_ARGUMENT', '作品 id 不合法');
        const html = await videoPage(ctx, eid);
        return parseDetail(hg, eid, html);
      },

      async resolvePlayback(params, ctx) {
        const eid = normalizeEid(params.mediaId);
        if (!eid) throw new hg.PluginError('INVALID_ARGUMENT', '作品 id 不合法');
        if (params.episodeId && params.episodeId !== 'main') {
          throw new hg.PluginError('NOT_FOUND', '这个来源只有一个正片分集');
        }
        const reason = params.reason || 'play';
        const key = streamCacheKey(eid);

        if (reason !== 'refresh') {
          const cached = await hg.storage.get(key);
          if (cached && Array.isArray(cached.streams) && cached.streams.length) {
            const exp = typeof cached.expiresAt === 'number' ? cached.expiresAt : 0;
            if (!exp || exp - Date.now() > 60000) {
              return { streams: cached.streams, servers: SERVERS, expiresAt: exp || undefined };
            }
          }
        }

        const html = await videoPage(ctx, eid);
        const { streams, expiresAt } = extractStreams(hg, html, params);
        if (!streams.length) {
          throw new hg.PluginError('UPSTREAM_CHANGED', '详情页里没有可用播放地址');
        }
        const now = Date.now();
        const ttl = expiresAt ? Math.max(30, Math.min(1800, Math.floor((expiresAt - now) / 1000) - 60)) : 600;
        try {
          await hg.storage.set(key, { streams, expiresAt: expiresAt || 0, at: now }, { ttlSec: ttl });
        } catch (err) {
          hg.log.warn('播放地址缓存写入失败', String(err && err.message));
        }
        return { streams, servers: SERVERS, expiresAt };
      },

      async matchUrl(params, ctx) {
        const url = String(params.url || '');
        const m = url.match(/^https?:\/\/(?:www\.)?xvideos\.com\/video\.([A-Za-z0-9]+)/i);
        if (!m) return null;
        return { mediaId: m[1], episodeId: 'main' };
      },
    },
  };
}

const SORTS = [
  { id: 'relevance', label: '相关度' },
  { id: 'uploaddate', label: '最新' },
  { id: 'rating', label: '评分' },
  { id: 'length', label: '时长' },
  { id: 'views', label: '播放量' },
];

const DATE_OPTIONS = [
  { id: 'all', label: '不限' },
  { id: 'today', label: '最近 3 天' },
  { id: 'week', label: '本周' },
  { id: 'month', label: '本月' },
  { id: '3month', label: '近 3 个月' },
  { id: '6month', label: '近 6 个月' },
];

const DURATION_OPTIONS = [
  { id: 'allduration', label: '不限' },
  { id: '1-3min', label: '1-3 分钟' },
  { id: '3-10min', label: '3-10 分钟' },
  { id: '10-20min', label: '10-20 分钟' },
  { id: '20min_more', label: '20 分钟以上' },
];

const QUALITY_OPTIONS = [
  { id: 'all', label: '不限' },
  { id: 'hd', label: '720P+' },
  { id: '1080P', label: '1080P+' },
];

const SERVERS = [
  { id: 'hls', label: 'HLS' },
  { id: 'mp4', label: 'MP4' },
];
