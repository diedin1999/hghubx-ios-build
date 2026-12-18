export const meta = {
  id: 'fhapi.source',
  name: '番号资源站',
  version: '1.1.0',
  protocol: 1,
  kind: 'source',
  description:
    '番号资源站（fhapi9.com）：苹果CMS 采集接口直连 /api.php/provide/vod/，24 万条、32 个扁平分类。列表与详情都走 JSON 接口，不用解析页面；播放地址是 *.fhv2026.com 上的直连 HLS（清单 METHOD=NONE，明文 TS，无需请求头）。站里挂着的空目录按接口返回的条数自动剔除，不写死分类名。',
  mature: true,
  linkDomains: ['fhapi9.com'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 15, playback: 20 },
};

const SITE = 'https://fhapi9.com';
const API_PATH = '/api.php/provide/vod/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 体育目录按既定口径不提供。这里不写死 ID，按分类名在运行时判定，站点加分类也能兜住。
const HIDDEN_LABEL = /体育/;

const DETAIL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*fhapi\d*\.[a-z]+\/(?:index\.php\/)?vod\/detail\/id\/(\d+)\.html/i;

const trim = s => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clamp = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const pageNo = cursor => {
  const n = Number(cursor);
  return Number.isInteger(n) && n > 0 ? n : 1;
};

function secondsOf(raw) {
  const text = trim(raw);
  if (!text) return 0;
  if (/^\d+$/.test(text)) return Number(text);
  const parts = text.split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return 0;
  return Math.round(parts.reduce((acc, n) => acc * 60 + n, 0));
}

function stampOf(raw) {
  const text = trim(raw);
  if (!text) return 0;
  const ms = Date.parse(text.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : 0;
}

function imageOf(raw) {
  const url = trim(raw);
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  return url.replace(/^http:/i, 'https:');
}

function plainText(raw) {
  return trim(String(raw || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '));
}

export default function (hg) {
  let cateCache = null;

  function origin() {
    const cur = hg.endpoint && hg.endpoint.current;
    if (cur && typeof cur.url === 'string' && cur.url) return cur.url.replace(/\/+$/, '');
    return SITE;
  }

  async function api(query, ctx, ttl) {
    const res = await hg.http.fetch({
      url: `${origin()}${API_PATH}`,
      query,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' },
      responseType: 'json',
      retry: 1,
      signal: ctx && ctx.signal,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 900 } } : {}),
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', `接口返回 ${res.status}`);
    const data = res.data;
    if (!data || typeof data !== 'object') throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的不是 JSON');
    if (Number(data.code) !== 1) throw new hg.PluginError('UPSTREAM_ERROR', trim(data.msg) || '接口拒绝了请求');
    if (!Array.isArray(data.list)) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回缺少 list');
    return data;
  }

  // 分类树只从接口里的 class 数组读，不写死在源码里。
  function categoriesOf(data) {
    const rows = Array.isArray(data && data.class) ? data.class : [];
    const out = [];
    const seen = new Set();
    for (const row of rows) {
      const id = trim(String(row && row.type_id != null ? row.type_id : ''));
      const label = trim(row && row.type_name);
      if (!id || !label || seen.has(id)) continue;
      if (String(row.type_pid || '0') !== '0') continue;
      if (HIDDEN_LABEL.test(label)) continue;
      seen.add(id);
      out.push({ id, label: clamp(label, 30) });
    }
    return out;
  }

  function hiddenIds(data) {
    const rows = Array.isArray(data && data.class) ? data.class : [];
    const ids = new Set();
    for (const row of rows) {
      const label = trim(row && row.type_name);
      if (label && HIDDEN_LABEL.test(label)) ids.add(trim(String(row.type_id)));
    }
    return ids;
  }

  // 站里挂了一批没有任何条目的空目录（图片/图文类），点进去必然是空列表。
  // 空不空只能查一次条数才知道，所以探一次 total 写进 storage，12 小时内不再探。
  const TOTALS_KEY = 'catTotals';
  const TOTALS_TTL = 12 * 3600;
  let totalsCache = null;
  let cateLoaded = false;

  async function readTotals() {
    if (totalsCache) return totalsCache;
    try {
      const hit = await hg.storage.get(TOTALS_KEY);
      if (hit && typeof hit === 'object') totalsCache = hit;
    } catch {
      /* 存储不可用就当没缓存 */
    }
    return totalsCache;
  }

  function rememberTotals(pairs) {
    if (!pairs.length) return;
    const map = { ...(totalsCache || {}) };
    for (const [id, total] of pairs) if (Number.isFinite(total) && total >= 0) map[id] = total;
    totalsCache = map;
    try {
      void hg.storage.set(TOTALS_KEY, map, { ttlSec: TOTALS_TTL }).catch(() => {});
    } catch {
      /* 存不下不影响本次结果 */
    }
  }

  // 只探还没记录过的分类，结果按条数合并进缓存；探测失败的分类不下结论（留着）。
  async function probeTotals(list, ctx) {
    const totals = await Promise.all(
      list.map(cat =>
        api({ ac: 'list', t: cat.id, pg: '1' }, ctx, 0)
          .then(data => Number(data.total) || 0)
          .catch(() => -1)
      )
    );
    rememberTotals(list.map((cat, i) => [cat.id, totals[i]]));
    return list.map((cat, i) => [cat.id, totals[i]]);
  }

  async function ensureCategories(ctx) {
    if (cateLoaded && cateCache && cateCache.length) return cateCache;
    const data = await api({ ac: 'list', pg: '1' }, ctx, 1800);
    const all = categoriesOf(data);
    if (!all.length) throw new hg.PluginError('UPSTREAM_CHANGED', '接口没有返回分类');
    const known = (await readTotals()) || {};
    const missing = all.filter(cat => !(cat.id in known));
    if (missing.length) await probeTotals(missing, ctx);
    const totals = (await readTotals()) || known;
    let list = all.filter(cat => !(cat.id in totals) || Number(totals[cat.id]) > 0);
    // 全空说明探测结果不可信，退回全量，别把源做空。
    if (!list.length) list = all;
    cateCache = list;
    cateLoaded = true;
    return list;
  }

  function itemOf(row) {
    const id = trim(String(row && row.vod_id != null ? row.vod_id : ''));
    const title = trim(row && row.vod_name);
    if (!id || !title) return null;
    const item = { id, title: clamp(title, 200), type: 'movie' };
    const cover = imageOf(row.vod_pic);
    if (cover) item.cover = cover;
    const backdrop = imageOf(row.vod_pic_thumb || row.vod_pic_slide);
    if (backdrop && backdrop !== cover) item.backdrop = backdrop;
    const year = Number(row.vod_year);
    if (Number.isInteger(year) && year > 1900 && year < 2200) item.year = year;
    const score = Number(row.vod_score);
    if (Number.isFinite(score) && score > 0 && score <= 10) item.score = Math.round(score * 10) / 10;
    const tags = [trim(row.type_name), trim(row.vod_area)].filter(Boolean).slice(0, 20);
    if (tags.length) item.tags = tags.map(t => clamp(t, 30));
    const badge = trim(row.vod_remarks);
    if (badge) item.badge = clamp(badge, 8);
    const duration = secondsOf(row.vod_duration);
    if (duration > 0) item.durationSec = duration;
    const updated = stampOf(row.vod_time);
    if (updated > 0) item.updatedAt = updated;
    const blurb = plainText(row.vod_blurb);
    if (blurb) item.description = clamp(blurb, 5000);
    return item;
  }

  function episodesOf(row) {
    const raw = trim(row && row.vod_play_url);
    if (!raw) return [];
    const out = [];
    const seen = new Set();
    for (const chunk of raw.split('#')) {
      const text = chunk.trim();
      if (!text) continue;
      const at = text.indexOf('$');
      const name = at >= 0 ? trim(text.slice(0, at)) : '';
      const url = at >= 0 ? trim(text.slice(at + 1)) : text;
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      const n = out.length + 1;
      out.push({
        id: `e${n}`,
        index: n,
        episodeNumber: n,
        label: clamp(name || (out.length ? `第${n}集` : '正片'), 200),
        url,
      });
    }
    return out;
  }

  function pageOf(data, cursor) {
    const page = Number(data.page) || pageNo(cursor);
    const pages = Number(data.pagecount) || 0;
    const items = [];
    const seen = new Set();
    for (const row of data.list) {
      const item = itemOf(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= 100) break;
    }
    return { items, next: pages > page ? String(page + 1) : null };
  }

  async function listPage(query, ctx, cursor, ttl) {
    const page = pageNo(cursor);
    const data = await api({ ...query, pg: String(page) }, ctx, ttl);
    return pageOf(data, page);
  }

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '主站', url: SITE }];
      },
    },

    home: {
      async getSections(params, ctx) {
        const base = await api({ ac: 'list', pg: '1' }, ctx, 600);
        const cats = categoriesOf(base);
        if (!cats.length) throw new hg.PluginError('UPSTREAM_CHANGED', '接口没有返回分类');
        // 有缓存就按缓存跳过空目录；没有缓存就多取几个候选，用返回的 total 现场判空。
        const totals = await readTotals();
        const pool = totals ? cats.filter(cat => !(cat.id in totals) || Number(totals[cat.id]) > 0) : cats;
        const picked = (pool.length >= 8 ? pool : cats).slice(0, 12);
        const got = await Promise.all(
          picked.map(cat =>
            api({ ac: 'list', t: cat.id, pg: '1' }, ctx, 300)
              .then(data => ({ cat, data, total: Number(data.total) || 0 }))
              .catch(() => null)
          )
        );
        const sections = [];
        const latest = pageOf(base, 1).items.slice(0, 24);
        if (latest.length) sections.push({ id: 'new', title: '最近更新', layout: 'grid', items: latest });
        const learned = [];
        for (const one of got) {
          if (!one) continue;
          learned.push([one.cat.id, one.total]);
          if (one.total === 0) continue;
          const items = pageOf(one.data, 1).items.slice(0, 24);
          if (items.length < 3) continue;
          sections.push({ id: `c${one.cat.id}`, title: one.cat.label, layout: sections.length ? 'grid' : 'banner', items });
          if (sections.length >= 9) break;
        }
        rememberTotals(learned);
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有可用分区');
        return { items: sections.slice(0, 9), next: null };
      },

      async listSection(params, ctx) {
        const id = trim(params && params.sectionId);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        const cursor = params && params.cursor;
        if (id === 'new') return listPage({ ac: 'list' }, ctx, cursor, 300);
        const m = id.match(/^c(\d+)$/);
        if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        const cats = await ensureCategories(ctx);
        if (!cats.some(cat => cat.id === m[1])) throw new hg.PluginError('INVALID_ARGUMENT', '分区已不存在');
        return listPage({ ac: 'list', t: m[1] }, ctx, cursor, 300);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return ensureCategories(ctx);
      },

      async list(params, ctx) {
        const id = trim(params && params.categoryId);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        const cats = await ensureCategories(ctx);
        if (!cats.some(cat => cat.id === id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
        return listPage({ ac: 'list', t: id }, ctx, params && params.cursor);
      },
    },

    search: {
      async search(params, ctx) {
        const query = trim(params && params.query);
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '搜索词不能为空');
        return listPage({ ac: 'list', wd: query }, ctx, params && params.cursor);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(params && params.id);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const data = await api({ ac: 'detail', ids: id }, ctx, 300);
        const row = data.list[0];
        if (!row) throw new hg.PluginError('NOT_FOUND', '内容不存在或已下架');
        if (hiddenIds(data).has(trim(String(row.type_id)))) {
          throw new hg.PluginError('NOT_FOUND', '该分类未提供');
        }
        const base = itemOf(row);
        if (!base) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的作品缺少标题');
        const episodes = episodesOf(row);
        if (!episodes.length) throw new hg.PluginError('CONTENT_LOCKED', '这部没有可播放的地址');

        const detail = { ...base };
        const overview = plainText(row.vod_content) || plainText(row.vod_blurb);
        if (overview) detail.description = clamp(overview, 5000);
        const people = [];
        const director = trim(row.vod_director);
        if (director) people.push({ name: clamp(director, 100), role: '导演' });
        for (const name of trim(row.vod_actor).split(/[,，、\/]/)) {
          const one = trim(name);
          if (one) people.push({ name: clamp(one, 100), role: '演员' });
          if (people.length >= 12) break;
        }
        if (people.length) detail.people = people.slice(0, 12);

        detail.playlists = [
          {
            id: 'main',
            label: clamp(trim(row.vod_play_from) || '正片', 200),
            kind: 'main',
            episodes: episodes.map(({ url, ...rest }) => rest),
          },
        ];
        if (episodes.length > 1) {
          detail.type = 'series';
          detail.episodeCount = episodes.length;
          detail.totalEpisodes = episodes.length;
        } else {
          detail.episodeCount = 1;
        }
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = trim(params && params.mediaId);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const wanted = Number((trim(params && params.episodeId).match(/^e(\d+)$/) || [])[1] || 0);
        const data = await api({ ac: 'detail', ids: id }, ctx, 0);
        const row = data.list[0];
        if (!row) throw new hg.PluginError('NOT_FOUND', '内容不存在或已下架');
        if (hiddenIds(data).has(trim(String(row.type_id)))) {
          throw new hg.PluginError('NOT_FOUND', '该分类未提供');
        }
        const episodes = episodesOf(row);
        const episode = episodes[(wanted > 0 ? wanted : 1) - 1] || episodes[0];
        if (!episode) throw new hg.PluginError('CONTENT_LOCKED', '这部没有可播放的地址');
        return {
          streams: [
            {
              url: episode.url,
              kind: 'media',
              format: 'hls',
              label: clamp(episode.label, 40) || 'HLS',
            },
          ],
        };
      },

      async matchUrl(params) {
        const raw = trim(params && params.url);
        const hit = raw.match(DETAIL_RE);
        if (hit) return { mediaId: hit[1] };
        const viaApi = raw.match(/[?&]ac=detail\b[^#]*[?&]ids=(\d+)/i);
        if (viaApi) return { mediaId: viaApi[1] };
        return null;
      },
    },
  };
}
