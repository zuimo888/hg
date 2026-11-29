/**
 * AcFun —— HPP 1.0 单文件数据源插件
 *
 * 站点：https://www.acfun.cn/
 * 已核实的接口（2026-11-29 实测，见 VERIFY.md）：
 *   分区导航  GET /rest/pc-direct/page/queryNavigators
 *   分区榜单  GET /rest/pc-direct/rank/channel?channelId=&subChannelId=0&rankLimit=&rankPeriod=DAY|THREE_DAYS|WEEK
 *   搜索      GET /rest/pc-direct/search/video?keyword=&pCursor=&type=video
 *   详情+播放 GET /v/ac<acId>[_<分P序号>]  → window.pageInfo = window.videoInfo = {...}
 *   播放清单  window.videoInfo.currentVideoInfo.ksPlayJson（HLS，含 1080p60 → 360p）
 *
 * 身份：作品 id 用 acId（dougaId，如 "34364366"），分集 id 用分P序号（"1"、"2"）。
 * 分P 页地址为 /v/ac<acId>_<序号>，序号 1 时省略后缀；越界序号返回空 currentVideoInfo。
 */

const BASE = 'https://www.acfun.cn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const NAV_KEY = 'nav:v1';

export const meta = {
  id: 'acfun.hpp',
  name: 'AcFun',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  description: 'AcFun 数据源：分区导航、分区榜单、搜索、详情与分P播放解析（HLS 1080p60 → 360p）。',
  homepage: 'https://www.acfun.cn/',
  linkDomains: ['www.acfun.cn', 'acfun.cn', 'm.acfun.cn'],
  defaultHeaders: {
    Referer: BASE + '/',
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
  },
  timeouts: { read: 25, playback: 45 },
  settings: [
    {
      key: 'homeRows',
      type: 'number',
      label: '首页分区行数',
      description: '首页除综合榜外再抓几行分区榜，0 表示只要综合榜。',
      default: 3,
      min: 0,
      max: 6,
    },
    {
      key: 'rankLimit',
      type: 'number',
      label: '榜单条数',
      description: '每行取多少条，上游单次上限 100。',
      default: 30,
      min: 10,
      max: 100,
    },
  ],
};

/* ---------------------------------------------------------------- 工具 */

const REQ_HEADERS = {
  'User-Agent': UA,
  Accept: 'application/json,text/html;q=0.9',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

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

async function fetchJson(hg, ctx, path, query) {
  const text = await fetchText(hg, ctx, path, query);
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new hg.PluginError('UPSTREAM_CHANGED', '上游返回的不是 JSON');
  }
  if (data && typeof data.result === 'number' && data.result !== 0) {
    throw new hg.PluginError('UPSTREAM_ERROR', '上游返回 result=' + data.result);
  }
  return data;
}

function clip(text, max) {
  if (typeof text !== 'string') return undefined;
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max) : t;
}

function stripTags(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/<[^>]*>/g, '');
}

function parseClock(text) {
  if (!text) return undefined;
  const parts = String(text).trim().split(':').map((n) => Number(n));
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

function mediaTypeFor(durationSec) {
  if (typeof durationSec !== 'number') return 'other';
  return durationSec >= 600 ? 'movie' : 'short';
}

function msToSec(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? Math.round(n / 1000) : undefined;
}

/** 榜单条目 → MediaItem */
function rankToItem(row) {
  if (!row || row.contentId == null) return null;
  const title = clip(row.contentTitle, 200);
  if (!title) return null;
  const durationSec = msToSec(row.durationMillis != null ? row.durationMillis : row.duration);
  const item = {
    id: String(row.contentId),
    title,
    type: mediaTypeFor(durationSec),
    entryEpisodeId: '1',
  };
  const cover = row.videoCover || row.coverUrl;
  if (cover) { item.cover = cover; item.backdrop = cover; }
  if (durationSec) item.durationSec = durationSec;
  const stats = {};
  if (Number.isFinite(Number(row.viewCount))) stats.plays = Number(row.viewCount);
  if (Number.isFinite(Number(row.likeCount))) stats.likes = Number(row.likeCount);
  if (Number.isFinite(Number(row.commentCount))) stats.comments = Number(row.commentCount);
  if (Object.keys(stats).length) item.stats = stats;
  if (row.userName) {
    const author = { id: row.userId != null ? String(row.userId) : row.userName, name: clip(row.userName, 200) || String(row.userName) };
    if (row.userImg) author.avatar = row.userImg;
    item.author = author;
  }
  const publishedAt = Number(row.contributeTime);
  if (Number.isFinite(publishedAt) && publishedAt > 0) item.publishedAt = publishedAt;
  const badge = row.channelName ? clip(row.channelName, 8) : undefined;
  if (badge) item.badge = badge;
  return item;
}

/** 搜索结果条目 → MediaItem */
function searchToItem(row) {
  if (!row || row.contentId == null) return null;
  const title = clip(stripTags(row.title || row.emTitle || ''), 200);
  if (!title) return null;
  const durationSec = parseClock(row.playDuration);
  const item = {
    id: String(row.contentId),
    title,
    type: mediaTypeFor(durationSec),
    entryEpisodeId: '1',
  };
  if (row.coverUrl) { item.cover = row.coverUrl; item.backdrop = row.coverUrl; }
  if (durationSec) item.durationSec = durationSec;
  const stats = {};
  if (Number.isFinite(Number(row.viewCount))) stats.plays = Number(row.viewCount);
  if (Number.isFinite(Number(row.commentCount))) stats.comments = Number(row.commentCount);
  if (Object.keys(stats).length) item.stats = stats;
  if (row.userName) {
    const author = { id: row.userId != null ? String(row.userId) : row.userName, name: clip(row.userName, 200) || String(row.userName) };
    if (row.userImg) author.avatar = row.userImg;
    item.author = author;
  }
  const publishedAt = Number(row.ctime);
  if (Number.isFinite(publishedAt) && publishedAt > 0) item.publishedAt = publishedAt;
  const desc = clip(row.decr, 5000);
  if (desc) item.description = desc;
  return item;
}

/**
 * 从详情页 HTML 里取出 window.videoInfo 的 JSON 对象。
 * 页面结构：window.pageInfo = window.videoInfo = {...};
 */
function extractVideoInfo(html) {
  const anchor = 'window.pageInfo = window.videoInfo = ';
  const at = html.indexOf(anchor);
  if (at < 0) return null;
  const start = html.indexOf('{', at + anchor.length - 1);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch (err) {
          return null;
        }
      }
    }
  }
  return null;
}

function acIdOf(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const m = s.match(/(?:ac)?(\d{2,12})(?:_\d+)?$/);
  if (m) return m[1];
  const m2 = s.match(/\/v\/ac(\d+)/);
  return m2 ? m2[1] : null;
}

function episodeIndex(raw) {
  const n = Number(String(raw == null ? '1' : raw).replace(/[^\d]/g, ''));
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function videoPath(acId, index) {
  return '/v/ac' + acId + (index > 1 ? '_' + index : '');
}

function streamsFromPlayInfo(hg, info, params) {
  const ksRaw = info && info.ksPlayJson;
  if (!ksRaw) return [];
  let ks;
  try {
    ks = typeof ksRaw === 'string' ? JSON.parse(ksRaw) : ksRaw;
  } catch (err) {
    return [];
  }
  const sets = Array.isArray(ks && ks.adaptationSet) ? ks.adaptationSet : [];
  const maxHeight = typeof params.maxHeight === 'number' ? params.maxHeight : undefined;
  const streams = [];
  const seen = new Set();
  for (const set of sets) {
    const reps = Array.isArray(set && set.representation) ? set.representation : [];
    for (const rep of reps) {
      if (!rep || !rep.url) continue;
      const url = String(rep.url);
      if (seen.has(url)) continue;
      const height = Number(rep.height);
      if (maxHeight && Number.isFinite(height) && height > maxHeight) continue;
      seen.add(url);
      const stream = {
        url,
        kind: 'media',
        format: 'hls',
        codec: 'h264',
        serverId: 'acfun',
      };
      if (Number.isFinite(height) && height > 0) stream.height = height;
      const label = clip(rep.qualityLabel || rep.qualityType, 40);
      if (label) stream.label = label;
      if (Number.isFinite(Number(rep.avgBitrate)) && Number(rep.avgBitrate) > 0) stream.bitrate = Number(rep.avgBitrate);
      streams.push(stream);
      if (streams.length >= 16) break;
    }
    if (streams.length >= 16) break;
  }
  streams.sort((a, b) => (b.height || 0) - (a.height || 0));
  return streams;
}

const SORTS = [
  { id: 'day', label: '日榜' },
  { id: 'three_days', label: '三日榜' },
  { id: 'week', label: '周榜' },
];

const PERIOD = { day: 'DAY', three_days: 'THREE_DAYS', week: 'WEEK' };

const SERVERS = [{ id: 'acfun', label: 'AcFun' }];

/* ---------------------------------------------------------------- 插件 */

export default function (hg) {
  async function loadNavigators(ctx) {
    const cached = await hg.storage.get(NAV_KEY);
    if (cached && Array.isArray(cached.list) && cached.list.length && Date.now() - cached.at < 7 * 864e5) {
      return cached.list;
    }
    const data = await fetchJson(hg, ctx, '/rest/pc-direct/page/queryNavigators');
    const rows = Array.isArray(data.data) ? data.data : [];
    const list = [];
    for (const row of rows) {
      if (!row || !row.navName) continue;
      const link = String(row.link || '');
      // 只保留 /v/list<N>/ 形式的视频分区；剧场、文章等非视频入口跳过
      const m = link.match(/\/v\/list(\d+)\//);
      if (!m) continue;
      list.push({ id: m[1], label: clip(row.navName, 200) || m[1], navId: row.id });
    }
    if (!list.length) throw new hg.PluginError('UPSTREAM_CHANGED', '分区导航解析不到视频分区');
    try {
      await hg.storage.set(NAV_KEY, { at: Date.now(), list }, { ttlSec: 7 * 86400 });
    } catch (err) {
      hg.log.warn('分区缓存写入失败', String(err && err.message));
    }
    return list;
  }

  async function rankPage(ctx, channelId, period, limit) {
    const data = await fetchJson(hg, ctx, '/rest/pc-direct/rank/channel', {
      channelId,
      subChannelId: 0,
      rankLimit: limit,
      rankPeriod: period,
    });
    const rows = Array.isArray(data.rankList) ? data.rankList : [];
    const items = [];
    const seen = new Set();
    for (const row of rows) {
      const item = rankToItem(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= 100) break;
    }
    return items;
  }

  async function loadVideo(ctx, acId, index) {
    const html = await fetchText(hg, ctx, videoPath(acId, index));
    const info = extractVideoInfo(html);
    if (!info) throw new hg.PluginError('UPSTREAM_CHANGED', '详情页里没有 videoInfo 数据');
    return info;
  }

  return {
    home: {
      async getSections(params, ctx) {
        const limit = Math.max(10, Math.min(100, Number(hg.settings.get('rankLimit')) || 30));
        const sections = [];
        const overall = await rankPage(ctx, 0, 'DAY', limit);
        if (overall.length) {
          sections.push({ id: 'rank:all', title: '综合榜', layout: 'grid', imageAspect: 'landscape', items: overall });
        }
        const rows = Math.max(0, Math.min(6, Number(hg.settings.get('homeRows') == null ? 3 : hg.settings.get('homeRows'))));
        if (rows > 0) {
          const navs = await loadNavigators(ctx);
          const picked = navs.slice(0, rows);
          const results = await Promise.all(picked.map((nav) => rankPage(ctx, nav.id, 'DAY', 20).then(
            (items) => ({ nav, items }),
            (err) => { hg.log.warn('分区榜加载失败 ' + nav.id, String(err && err.message)); return null; },
          )));
          for (const res of results) {
            if (!res || !res.items.length) continue;
            sections.push({
              id: 'rank:' + res.nav.id,
              title: res.nav.label,
              layout: 'row',
              imageAspect: 'landscape',
              items: res.items,
            });
          }
        }
        return { items: sections, next: null };
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const navs = await loadNavigators(ctx);
        return navs.map((nav) => ({ id: nav.id, label: nav.label, sorts: SORTS }));
      },
      async list(params, ctx) {
        const period = PERIOD[params.sort] || 'DAY';
        const limit = Math.max(10, Math.min(100, Number(params.limit) || 30));
        const items = await rankPage(ctx, params.categoryId, period, limit);
        // 榜单接口没有分页参数，一次返回全部
        return { items, next: null };
      },
    },

    search: {
      async search(params, ctx) {
        const query = String(params.query || '').trim();
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '请输入搜索词');
        const page = params.cursor ? Math.max(1, parseInt(params.cursor, 10) || 1) : 1;
        const data = await fetchJson(hg, ctx, '/rest/pc-direct/search/video', {
          keyword: query,
          pCursor: page,
          type: 'video',
        });
        const rows = Array.isArray(data.videoList) ? data.videoList : [];
        const items = [];
        const seen = new Set();
        for (const row of rows) {
          const item = searchToItem(row);
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
          if (items.length >= 100) break;
        }
        const total = Number(data.totalNum);
        const hasMore = items.length > 0 && (!Number.isFinite(total) || page * 30 < total);
        return { items, next: hasMore ? String(page + 1) : null };
      },
    },

    media: {
      async getDetail(params, ctx) {
        const acId = acIdOf(params.id);
        if (!acId) throw new hg.PluginError('INVALID_ARGUMENT', '作品 id 不合法');
        const info = await loadVideo(ctx, acId, 1);
        if (!info || !info.title) throw new hg.PluginError('NOT_FOUND', '作品不存在');

        const durationSec = msToSec(info.durationMillis);
        const item = {
          id: acId,
          title: clip(info.title, 200) || acId,
          type: mediaTypeFor(durationSec),
          entryEpisodeId: '1',
        };
        const cover = info.coverUrl;
        if (cover) { item.cover = cover; item.backdrop = cover; }
        const desc = clip(info.description, 5000);
        if (desc) item.description = desc;

        const tags = [];
        if (Array.isArray(info.tagList)) {
          for (const raw of info.tagList) {
            const t = clip(String(raw || ''), 30);
            if (t && tags.indexOf(t) < 0 && tags.length < 20) tags.push(t);
          }
        }
        if (info.channel && info.channel.name) {
          const c = clip(info.channel.name, 30);
          if (c && tags.indexOf(c) < 0 && tags.length < 20) tags.push(c);
        }
        if (tags.length) item.tags = tags;

        if (durationSec) item.durationSec = durationSec;
        const stats = {};
        if (Number.isFinite(Number(info.viewCount))) stats.plays = Number(info.viewCount);
        if (Number.isFinite(Number(info.likeCount))) stats.likes = Number(info.likeCount);
        if (Number.isFinite(Number(info.commentCount))) stats.comments = Number(info.commentCount);
        if (Object.keys(stats).length) item.stats = stats;
        if (info.user && info.user.name) {
          item.author = {
            id: info.user.id != null ? String(info.user.id) : String(info.user.name),
            name: clip(info.user.name, 200) || String(info.user.name),
          };
        }
        const publishedAt = Number(info.createTimeMillis);
        if (Number.isFinite(publishedAt) && publishedAt > 0) item.publishedAt = publishedAt;

        const parts = Array.isArray(info.videoList) ? info.videoList : [];
        const episodes = [];
        if (parts.length > 1) {
          parts.forEach((part, i) => {
            const ep = {
              id: String(i + 1),
              index: i + 1,
              label: clip(part.title || part.fileName, 200) || String(i + 1),
            };
            const title = clip(part.title, 200);
            if (title) ep.title = title;
            const sec = msToSec(part.durationMillis);
            if (sec) ep.durationSec = sec;
            episodes.push(ep);
          });
        } else {
          const ep = { id: '1', index: 1, label: '正片', title: item.title };
          if (durationSec) ep.durationSec = durationSec;
          episodes.push(ep);
        }

        return {
          ...item,
          playlists: [{ id: 'main', label: parts.length > 1 ? '分P' : '正片', kind: 'main', episodes }],
        };
      },

      async resolvePlayback(params, ctx) {
        const acId = acIdOf(params.mediaId);
        if (!acId) throw new hg.PluginError('INVALID_ARGUMENT', '作品 id 不合法');
        const index = episodeIndex(params.episodeId);
        const info = await loadVideo(ctx, acId, index);
        const current = info && info.currentVideoInfo;
        if (!current || !current.id) throw new hg.PluginError('NOT_FOUND', '这个分P不存在');

        const streams = streamsFromPlayInfo(hg, current, params);
        if (!streams.length) {
          throw new hg.PluginError('UPSTREAM_CHANGED', '播放清单里没有可用地址');
        }
        const result = { streams, servers: SERVERS };
        const durationSec = msToSec(current.durationMillis != null ? current.durationMillis : info.durationMillis);
        if (durationSec) result.durationSec = durationSec;
        return result;
      },

      async matchUrl(params, ctx) {
        const url = String(params.url || '');
        const m = url.match(/^https?:\/\/(?:www\.|m\.)?acfun\.cn\/v\/ac(\d+)(?:_(\d+))?/i);
        if (!m) return null;
        return { mediaId: m[1], episodeId: m[2] ? String(m[2]) : '1' };
      },
    },
  };
}
