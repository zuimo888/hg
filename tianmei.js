/**
 * 天美影院（tianmei.one）—— HPP 1.0 单文件数据源插件
 *
 * 站点是 MacCMS（苹果CMS）模板，已核实（2026-11-29 实测，见 VERIFY.md）：
 *   分类列表  GET /index.php/vod/type/id/<N>.html
 *   分类分页  GET /index.php/vod/type/id/<N>/page/<p>.html   （p 从 1 开始）
 *   搜索      GET /index.php/vod/search/page/<p>/wd/<关键词>.html
 *   详情      GET /index.php/vod/detail/id/<id>.html
 *   播放      GET /index.php/vod/play/id/<id>/sid/1/nid/1.html
 *   播放配置  var player_aaaa = {... "encrypt":0, "url":"https://…/a.m3u8" …}
 *
 * 身份：作品 id 用 MacCMS 的数字 id（detail/play 链接里的 id），稳定不变。
 * 已知：封面 CDN（aliyun.cctv05.com）对非浏览器来源返回 403，插件照实返回地址，
 *       由宿主的媒体请求层去取；本机实测直接抓取被拒（见 VERIFY.md 限制）。
 */

const BASE = 'https://www.tianmei.one';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const HOME = BASE + '/';
const CATE_KEY = 'cate:v1';
const PARENT_ID = 'domestic';

export const meta = {
  id: 'tianmei.hpp',
  name: '国内传媒合集',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  description: '国内传媒合集：17 个传媒分区、搜索、详情与 HLS 播放解析。',
  homepage: HOME,
  linkDomains: ['www.tianmei.one', 'tianmei.one'],
  defaultHeaders: {
    Referer: HOME,
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
  },
  timeouts: { read: 25, playback: 45 },
};

/** 站点导航实测的 17 个传媒分区；首页导航解析失败时用它兜底。 */
const CATE_FALLBACK = [
  { id: '1', label: '麻豆视频' },
  { id: '2', label: '91制片厂' },
  { id: '3', label: '天美影院' },
  { id: '4', label: '蜜桃传媒' },
  { id: '5', label: '皇家华人' },
  { id: '6', label: '星空传媒' },
  { id: '7', label: '精东影业' },
  { id: '8', label: '性视界传媒' },
  { id: '9', label: '草莓原创' },
  { id: '10', label: '萝莉社' },
  { id: '11', label: '兔子先生' },
  { id: '12', label: '杏吧原创' },
  { id: '13', label: 'HongKongDoll' },
  { id: '14', label: '糖心Vlog' },
  { id: '15', label: '猛料原创' },
  { id: '16', label: '其它传媒' },
  { id: '17', label: 'SA国际传媒' },
];

/* ---------------------------------------------------------------- 工具 */

const REQ_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

async function fetchText(hg, ctx, path, query, opts) {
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
  // MacCMS 对不存在的详情 id 返回 500，这里按「找不到」处理
  if (opts && opts.notFoundOnServerError && res.status >= 500) {
    throw new hg.PluginError('NOT_FOUND', '作品不存在（上游 ' + res.status + '）');
  }
  if (res.status === 429) throw new hg.PluginError('RATE_LIMITED', '上游限流', { retryAfterSec: 30 });
  if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', '上游返回 ' + res.status, { retryable: res.status >= 500 });
  return res.data;
}

function clip(text, max) {
  if (typeof text !== 'string') return undefined;
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max) : t;
}

function stripTags(text) {
  return String(text == null ? '' : text).replace(/<[^>]*>/g, ' ');
}

function absUrl(u) {
  if (!u) return undefined;
  const s = String(u).trim();
  if (!s) return undefined;
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('/')) return BASE + s;
  return s;
}

/** 从任意 detail/play 链接里取数字 id。 */
function eidFromHref(href) {
  const m = String(href || '').match(/\/vod\/(?:detail|play)\/id\/(\d+)/);
  return m ? m[1] : null;
}

function eidOf(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  if (/^\d{1,12}$/.test(s)) return s;
  const byHref = eidFromHref(s);
  if (byHref) return byHref;
  const m = s.match(/(\d{1,12})/);
  return m ? m[1] : null;
}

function nidOf(raw) {
  const m = String(raw == null ? '' : raw).match(/nid\/(\d+)/);
  if (m) return m[1];
  const n = String(raw == null ? '' : raw).replace(/[^\d]/g, '');
  return n || '1';
}

function parseDate(text) {
  const m = String(text || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return undefined;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
  return Number.isFinite(t) ? t : undefined;
}

/** 卡片文本里的日期（添加时间） */
function cardDate(node) {
  const em = node.first('em');
  return parseDate(em ? em.text() : '');
}

function cardToItem(node) {
  const link = node.first('a.item-link') || node.first('a[href*="/vod/"]');
  if (!link) return null;
  const href = link.attr('href') || '';
  const eid = eidFromHref(href);
  if (!eid) return null;

  const nameNode = node.first('a.movie-name') || link;
  // 注意：搜索页的 title 属性是没渲染的宏（如 "[searchlist:name]"），优先用链接文字
  let title = clip(nameNode.text(), 200);
  if (!title) {
    const t = nameNode.attr('title') || link.attr('title') || '';
    if (t && t.indexOf('[') !== 0) title = clip(t, 200);
  }
  if (!title) return null;

  const img = node.first('img');
  const cover = img ? absUrl(img.attr('src') || img.attr('data-src')) : undefined;

  const item = { id: eid, title, type: 'movie', entryEpisodeId: '1' };
  if (cover) { item.cover = cover; item.backdrop = cover; }
  const publishedAt = cardDate(node);
  if (publishedAt) item.publishedAt = publishedAt;
  return item;
}

/** 页脚翻页信息：共 5378 条数据,当前 1/180 页 */
function pageInfo(html) {
  const m = String(html).match(/共\s*(\d+)\s*条数据[，,]\s*当前\s*(\d+)\s*\/\s*(\d+)\s*页/);
  if (!m) return { total: undefined, page: undefined, pages: undefined };
  return { total: Number(m[1]), page: Number(m[2]), pages: Number(m[3]) };
}

function parseListing(hg, html, limit, page) {
  const root = hg.html.parse(html);
  const nodes = root.select('div.box-item');
  const items = [];
  const seen = new Set();
  const max = Math.min(typeof limit === 'number' && limit > 0 ? limit : 30, 100);
  for (const node of nodes) {
    if (items.length >= max) break;
    const item = cardToItem(node);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  const info = pageInfo(html);
  let next = null;
  if (info.page != null && info.pages != null) {
    if (info.page < info.pages) next = String(info.page + 1); // 上游页码从 1 开始
    if (info.page === info.pages) next = null;
  } else if (items.length > 0 && root.select('a[title="下一页"]').length > 0) {
    next = String((page || 1) + 1);
  }
  return { items, next, root, info };
}

const CATE_RE = /<a[^>]+href="\/index\.php\/vod\/type\/id\/(\d+)\.html"[^>]*>([\s\S]{0,40}?)<\/a>/g;

function parseCategories(html) {
  const out = [];
  const seen = new Set();
  let m;
  CATE_RE.lastIndex = 0;
  while ((m = CATE_RE.exec(html))) {
    const id = m[1];
    if (seen.has(id)) continue;
    const label = clip(stripTags(m[2]), 200);
    if (!label) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

/* ---------------------------------------------------------------- 插件 */

export default function (hg) {
  async function loadCategories(ctx) {
    const cached = await hg.storage.get(CATE_KEY);
    if (cached && Array.isArray(cached.list) && cached.list.length === CATE_FALLBACK.length
      && Date.now() - cached.at < 7 * 864e5) {
      return cached.list;
    }
    let list = [];
    try {
      const html = await fetchText(hg, ctx, '/');
      list = parseCategories(html);
    } catch (err) {
      hg.log.warn('分区导航解析失败，用内置表', String(err && err.message));
    }
    if (list.length < 2) list = CATE_FALLBACK.slice();
    try {
      await hg.storage.set(CATE_KEY, { at: Date.now(), list }, { ttlSec: 7 * 86400 });
    } catch (err) {
      hg.log.warn('分区缓存写入失败', String(err && err.message));
    }
    return list;
  }

  /** 详情页里的 主演/类型/更新日期/剧情 */
  function detailFields(html) {
    const pick = (label) => {
      const re = new RegExp('<span class="info-label">' + label + '</span></li>\\s*<li[^>]*>([\\s\\S]{0,300}?)</li>');
      const m = html.match(re);
      return m ? clip(stripTags(m[1]), 5000) : undefined;
    };
    const summary = html.match(/<p class="summary">([\s\S]{0,6000}?)<\/p>/);
    return {
      actors: pick('主演'),
      genre: pick('类型'),
      director: pick('导演'),
      updated: pick('更新日期'),
      summary: summary ? clip(stripTags(summary[1]), 5000) : undefined,
    };
  }

  /** 详情页里的分集（MacCMS 的 sid/nid 列表） */
  function detailEpisodes(hg, html, id) {
    const root = hg.html.parse(html);
    const links = root.select('a[href*="/vod/play/id/' + id + '/"]');
    const out = [];
    const seen = new Set();
    for (const a of links) {
      const href = a.attr('href') || '';
      const nid = nidOf(href);
      if (seen.has(nid)) continue;
      seen.add(nid);
      const label = clip(stripTags(a.text()), 40) || nid;
      out.push({ id: nid, index: out.length + 1, label });
      if (out.length >= 5000) break;
    }
    if (!out.length) out.push({ id: '1', index: 1, label: '正片' });
    return out;
  }

  return {
    catalog: {
      async getCategories(params, ctx) {
        const list = await loadCategories(ctx);
        // 17 个传媒分区直接作为顶层分类
        return list.map((c) => ({ id: c.id, label: c.label, sorts: [] }));
      },
      async list(params, ctx) {
        const page = params.cursor ? Math.max(1, parseInt(params.cursor, 10) || 1) : 1;
        let categoryId = String(params.categoryId == null ? '' : params.categoryId);
        if (!/^\d+$/.test(categoryId)) {
          // 兜底：空 id 或旧版父分类 id，落到第一个传媒分区
          const list = await loadCategories(ctx);
          categoryId = list[0].id;
        }
        const path = page > 1
          ? '/index.php/vod/type/id/' + categoryId + '/page/' + page + '.html'
          : '/index.php/vod/type/id/' + categoryId + '.html';
        const html = await fetchText(hg, ctx, path);
        const { items, next } = parseListing(hg, html, params.limit, page);
        return { items, next };
      },
    },

    search: {
      async search(params, ctx) {
        const query = String(params.query || '').trim();
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '请输入搜索词');
        const page = params.cursor ? Math.max(1, parseInt(params.cursor, 10) || 1) : 1;
        const path = '/index.php/vod/search/page/' + page + '/wd/' + encodeURIComponent(query) + '.html';
        const html = await fetchText(hg, ctx, path);
        const { items, next } = parseListing(hg, html, params.limit, page);
        return { items, next };
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = eidOf(params.id);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '作品 id 不合法');
        const html = await fetchText(hg, ctx, '/index.php/vod/detail/id/' + id + '.html', undefined, { notFoundOnServerError: true });
        const titleMatch = html.match(/<title>([\s\S]{0,300}?)<\/title>/);
        let title = clip(stripTags(titleMatch ? titleMatch[1] : ''), 200) || ('天美 ' + id);
        title = title.replace(/\s*详情介绍\s*-\s*天美影院\s*$/, '').replace(/\s*-\s*天美影院\s*$/, '');

        const fields = detailFields(html);
        const img = html.match(/<img[^>]+src="(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp))"/i);
        const cover = img ? absUrl(img[1]) : undefined;

        const tags = [];
        if (fields.genre) {
          for (const part of fields.genre.split(/[\s,，、/]+/)) {
            const t = clip(part, 30);
            if (t && tags.indexOf(t) < 0 && tags.length < 20) tags.push(t);
          }
        }

        const item = { id, title, type: 'movie', entryEpisodeId: '1' };
        if (cover) { item.cover = cover; item.backdrop = cover; }
        if (fields.summary && fields.summary.length >= 4) item.description = fields.summary;
        if (tags.length) item.tags = tags;
        if (fields.actors) {
          item.author = { id: fields.actors, name: clip(fields.actors, 200) };
        }
        const publishedAt = parseDate(fields.updated);
        if (publishedAt) item.publishedAt = publishedAt;

        const episodes = detailEpisodes(hg, html, id);
        return {
          ...item,
          playlists: [{ id: 'main', label: episodes.length > 1 ? '分集' : '正片', kind: 'main', episodes }],
        };
      },

      async resolvePlayback(params, ctx) {
        const id = eidOf(params.mediaId);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '作品 id 不合法');
        const nid = nidOf(params.episodeId);
        const html = await fetchText(hg, ctx, '/index.php/vod/play/id/' + id + '/sid/1/nid/' + nid + '.html');

        const m = html.match(/var\s+player_aaaa\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
        if (!m) throw new hg.PluginError('UPSTREAM_CHANGED', '播放页里没有 player_aaaa 配置');
        let cfg;
        try {
          cfg = JSON.parse(m[1]);
        } catch (err) {
          throw new hg.PluginError('UPSTREAM_CHANGED', 'player_aaaa 不是合法 JSON');
        }
        const encrypt = Number(cfg.encrypt == null ? 0 : cfg.encrypt);
        if (encrypt !== 0) {
          throw new hg.PluginError('UNSUPPORTED', '该视频使用了加密播放配置（encrypt=' + encrypt + '），当前版本不支持');
        }
        const url = absUrl(cfg.url);
        if (!url) throw new hg.PluginError('CONTENT_LOCKED', '这一集没有可播放地址');

        const isHls = /\.m3u8(\?|$)/i.test(url);
        const isMp4 = /\.mp4(\?|$)/i.test(url);
        if (!isHls && !isMp4) {
          throw new hg.PluginError('UNSUPPORTED', '未识别的播放地址格式：' + url.slice(0, 60));
        }
        const stream = { url, kind: 'media', format: isHls ? 'hls' : 'progressive', codec: 'h264', serverId: 'line1' };
        if (isHls) stream.label = 'HLS';

        const result = { streams: [stream], servers: [{ id: 'line1', label: '线路 1' }] };
        if (cfg.from) result.streams[0].label = result.streams[0].label || String(cfg.from);
        return result;
      },

      async matchUrl(params, ctx) {
        const url = String(params.url || '');
        if (!/^https?:\/\/(?:www\.)?tianmei\.one\//i.test(url)) return null;
        const m = url.match(/\/vod\/(?:detail|play)\/id\/(\d+)/);
        if (!m) return null;
        return { mediaId: m[1], episodeId: nidOf(url) };
      },
    },
  };
}
