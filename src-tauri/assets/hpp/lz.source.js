export const meta = {
  id: 'lz.source',
  name: '量子资源网',
  version: '1.0.1',
  mature: true,
  protocol: 1,
  kind: 'source',
  description:
    '量子资源网（lzcaiji.com）采集接口单文件数据源：首页分区、电影/剧集/综艺/动漫/体育分类树、关键词搜索、详情与 m3u8 直连播放；16.6 万条片库，父栏目按子栏目顺序走通全部条目，分片是明文 MPEG-TS。',
  timeouts: { read: 20, playback: 25 },
};

// 站点公布的 JSON 主接口与备用接口。
const APIS = [
  'https://lzzyapi.com/api.php/provide/vod/',
  'https://cj.lziapi.com/api.php/provide/vod/',
];

// 只藏体育：体育（36）连同足球（37）、篮球（38）、网球（39）、斯诺克（40）。
// 注意 ac=list 的返回里没有 type_id_1（父栏目编号），列表模式下没法靠父编号过滤，
// 所以子栏目的编号必须逐个列在这里，否则条目会从全站列表和搜索里漏出来。
// 其余栏目（含伦理片）照站点原样给出，因此 meta.mature 为 true。
const HIDDEN_TYPES = new Set(['36', '37', '38', '39', '40']);

// 首页每屏取一个体量够大的叶子栏目，栏目名读接口的 class 表，不在源码里写死。
const HOME_TYPES = ['46', '35', '11', '13', '30'];
const TODAY_HOURS = '24';

const TREE_TTL_MS = 30 * 60 * 1000;

const norm = s => (typeof s === 'string' ? s : '');

// 类型判定：先看叶子，再看父栏目（type_id_1 是父栏目编号）。
const LEAF_TYPE = { 20: 'documentary', 34: 'movie', 35: 'short', 45: 'short', 46: 'series', 49: 'anime', 52: 'anime' };
const PARENT_TYPE = { 1: 'movie', 2: 'series', 3: 'variety', 4: 'anime', 36: 'other' };

function typeOf(row) {
  const leaf = LEAF_TYPE[Number(row.type_id)];
  if (leaf) return leaf;
  const parent = PARENT_TYPE[Number(row.type_id_1)] || PARENT_TYPE[Number(row.type_id)];
  if (parent) return parent;
  const name = norm(row.type_name) || norm(row.vod_class);
  if (/动漫|动画|漫剧/.test(name)) return 'anime';
  if (/综艺/.test(name)) return 'variety';
  if (/纪录/.test(name)) return 'documentary';
  if (/解说|预告|短剧|片花/.test(name)) return 'short';
  if (/剧/.test(name)) return 'series';
  if (/片|电影/.test(name)) return 'movie';
  return 'other';
}

function imageOf(raw) {
  const url = norm(raw).trim().split('#')[0];
  if (!url) return '';
  if (url.startsWith('//')) return 'https:' + url;
  if (/^https:\/\//i.test(url)) return url;
  if (/^http:\/\//i.test(url)) return 'https://' + url.slice('http://'.length);
  return '';
}

function plainText(html) {
  return norm(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function visible(list, hidden) {
  if (!hidden || !hidden.size) return (list || []).slice();
  const out = [];
  for (const row of list || []) {
    if (hidden.has(String(row.type_id)) || hidden.has(String(row.type_id_1))) continue;
    out.push(row);
  }
  return out;
}

function episodeCountOf(row) {
  const urls = norm(row.vod_play_url);
  if (urls) {
    const n = (urls.split('$$$')[0] || '').split('#').filter(x => x.includes('$')).length;
    if (n > 0) return n;
  }
  // 列表接口（ac=list）不带 vod_play_url，退回集合字段。
  const serial = Number(norm(row.vod_serial).replace(/[^\d]/g, ''));
  return Number.isFinite(serial) && serial > 0 ? serial : 0;
}

function toItem(row) {
  const item = {
    id: String(row.vod_id),
    title: norm(row.vod_name).slice(0, 200),
    type: typeOf(row),
  };
  const cover = imageOf(row.vod_pic);
  if (cover) item.cover = cover;
  const tags = [];
  for (const raw of [row.type_name, row.vod_area, row.vod_lang, ...norm(row.vod_class).split(/[,，、\/]/)]) {
    const t = norm(raw).trim();
    if (t && t.length <= 30 && !tags.includes(t)) tags.push(t);
    if (tags.length >= 20) break;
  }
  if (tags.length) item.tags = tags;
  const score = Number(row.vod_score);
  if (Number.isFinite(score) && score > 0 && score <= 10) item.score = score;
  const year = Number(norm(row.vod_year).replace(/[^\d]/g, '').slice(0, 4));
  if (Number.isFinite(year) && year > 1900 && year < 2100) item.year = year;
  const total = episodeCountOf(row);
  if (total > 1) {
    item.type = 'series';
    item.episodeCount = total;
  }
  const remarks = norm(row.vod_remarks);
  if (remarks) item.badge = remarks.slice(0, 8);
  const desc = plainText(row.vod_blurb) || plainText(row.vod_content);
  if (desc) item.description = desc.slice(0, 400);
  return item;
}

// 这个站每条作品带两组播放地址：
//   liangzi  → https://v.lzcdnNN.com/share/<hash>        分享页（站点自己的解析入口）
//   lzm3u8   → https://v.lzcdnNN.com/日期/编号_<hash8>/index.m3u8   直连清单（明文 TS）
// 直连那组能直接播，排第一；只有分享页的条目退化成「外部打开」。
function isDirect(url) {
  return /\.m3u8(\?|$)/i.test(url);
}

function parsePlaylists(row) {
  const froms = norm(row.vod_play_from).split('$$$').filter(Boolean);
  const groups = norm(row.vod_play_url).split('$$$');
  const playlists = [];
  groups.forEach((group, gi) => {
    const episodes = [];
    group.split('#').forEach((entry, ei) => {
      const text = entry.trim();
      if (!text) return;
      const at = text.indexOf('$');
      const label = at > 0 ? text.slice(0, at) : String(ei + 1);
      const url = at > 0 ? text.slice(at + 1) : text;
      if (!/^https?:\/\//i.test(url)) return;
      episodes.push({ id: `p${gi}e${episodes.length}`, index: episodes.length + 1, label: label.trim() || String(ei + 1), url });
    });
    if (!episodes.length) return;
    const direct = isDirect(episodes[0].url);
    const flag = norm(froms[gi]).toLowerCase();
    playlists.push({
      id: `p${gi}`,
      label: direct ? 'M3U8直连' : flag.includes('liangzi') ? '量子分享页' : '分享页',
      kind: direct ? 'main' : 'other',
      episodes,
    });
  });
  playlists.sort((a, b) => (a.kind === 'main' ? 0 : 1) - (b.kind === 'main' ? 0 : 1));
  playlists.forEach((p, i) => {
    p.id = `p${i}`;
    p.episodes.forEach((e, j) => {
      e.id = `p${i}e${j}`;
      e.index = j + 1;
    });
  });
  return playlists;
}

async function probeManifest(hg, url, ctx) {
  try {
    const res = await hg.http.fetch({
      url,
      responseType: 'text',
      timeoutMs: 7000,
      retry: 0,
      maxBytes: 256 * 1024,
      signal: ctx.signal,
    });
    const body = norm(res.data);
    if (res.ok && body.trimStart().startsWith('#EXTM3U')) return { ok: true, note: `HTTP ${res.status} 清单正常` };
    return { ok: false, note: `HTTP ${res.status}${body ? ' ' + body.replace(/\s+/g, ' ').slice(0, 40) : ''}` };
  } catch (error) {
    if (error && error.code === 'CANCELLED') throw error;
    return { ok: false, note: (error && error.code) || String(error).slice(0, 40) };
  }
}

export default hg => {
  let tree = null;
  const hidden = new Set(HIDDEN_TYPES);

  async function call(query, ctx) {
    let lastError = null;
    for (let i = 0; i < APIS.length; i++) {
      try {
        const res = await hg.http.fetch({
          url: APIS[i],
          query,
          responseType: 'json',
          headers: { Accept: 'application/json' },
          timeoutMs: 15000,
          retry: i === 0 ? 1 : 0,
          signal: ctx.signal,
          cache: { ttlSec: 180, staleIfErrorSec: 900 },
        });
        if (!res.ok) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', `量子资源采集接口返回 ${res.status}`);
          continue;
        }
        const data = res.data;
        if (!data || typeof data !== 'object' || !Array.isArray(data.list)) {
          lastError = new hg.PluginError('UPSTREAM_CHANGED', '量子资源采集接口返回结构已变化');
          continue;
        }
        if (Number(data.code) !== 1) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', norm(data.msg) || '量子资源采集接口拒绝了请求');
          continue;
        }
        return data;
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
      }
    }
    throw lastError || new hg.PluginError('UPSTREAM_ERROR', '量子资源采集接口不可用');
  }

  async function loadTree(ctx) {
    if (tree && Date.now() - tree.at < TREE_TTL_MS) return tree;
    const data = await call({ ac: 'list', pg: 1 }, ctx);
    const classes = Array.isArray(data.class) ? data.class : [];
    if (!classes.length) throw new hg.PluginError('UPSTREAM_CHANGED', '采集接口未返回栏目表');
    const labels = {};
    const pidOf = {};
    const kids = {};
    for (const c of classes) {
      const id = String(c.type_id);
      const parent = String(c.type_pid);
      labels[id] = norm(c.type_name);
      pidOf[id] = parent;
      if (parent === '0' || hidden.has(id) || hidden.has(parent)) continue;
      (kids[parent] = kids[parent] || []).push(id);
    }
    const tops = classes
      .filter(c => String(c.type_pid) === '0' && !hidden.has(String(c.type_id)))
      .map(c => String(c.type_id));
    tree = { at: Date.now(), labels, pidOf, kids, tops: tops.filter(id => !hidden.has(id)) };
    return tree;
  }

  function pageOf(data) {
    const page = Number(data.page) || 1;
    const pageCount = Number(data.pagecount) || 1;
    const items = visible(data.list, hidden).map(toItem);
    const out = { items };
    if (page < pageCount && items.length) out.next = String(page + 1);
    return out;
  }

  const cursorPage = cursor => {
    const n = Number(cursor);
    return Number.isInteger(n) && n > 0 ? n : 1;
  };

  async function detailRow(id, ctx) {
    const data = await call({ ac: 'detail', ids: id }, ctx);
    const list = data.list || [];
    const found = list.find(r => String(r.vod_id) === id) || list[0];
    if (!found) throw new hg.PluginError('NOT_FOUND', '作品不存在');
    return found;
  }

  return {
    home: {
      async getSections(params, ctx) {
        const t = await loadTree(ctx);
        const labelOf = id => t.labels[id] || '';

        const wanted = HOME_TYPES.filter(id => !hidden.has(id) && labelOf(id));
        const [today, ...rows] = await Promise.all([
          call({ ac: 'list', h: TODAY_HOURS, pg: 1 }, ctx).catch(() => null),
          ...wanted.map(id => call({ ac: 'list', t: id, pg: 1 }, ctx).catch(() => null)),
        ]);

        const sections = [];
        const todayItems = today ? visible(today.list, hidden).map(toItem) : [];
        if (todayItems.length) {
          sections.push({ id: 'today', title: '今日更新', layout: 'row', items: todayItems, more: true });
        }
        rows.forEach((data, i) => {
          if (!data) return;
          const items = visible(data.list, hidden).map(toItem);
          if (!items.length) return;
          sections.push({ id: `t${wanted[i]}`, title: labelOf(wanted[i]), layout: 'row', items, more: true });
        });
        if (!sections.length) {
          const latest = await call({ ac: 'list', pg: 1 }, ctx);
          sections.push({ id: 'latest', title: '最新更新', layout: 'row', items: visible(latest.list, hidden).map(toItem), more: true });
        }
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String(params.sectionId || '');
        const pg = cursorPage(params.cursor);
        if (id === 'today') return pageOf(await call({ ac: 'list', h: TODAY_HOURS, pg }, ctx));
        if (id === 'latest') return pageOf(await call({ ac: 'list', pg }, ctx));
        const m = id.match(/^t(\d+)$/);
        if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '未知的首页分区');
        return pageOf(await call({ ac: 'list', t: m[1], pg }, ctx));
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const t = await loadTree(ctx);
        const out = [{ id: 'all', label: '最新更新' }];
        for (const id of t.tops) {
          if (hidden.has(id)) continue;
          const label = t.labels[id];
          if (!label) continue;
          const kids = (t.kids[id] || []).filter(k => !hidden.has(k) && t.labels[k]);
          if (!kids.length) {
            out.push({ id, label });
            continue;
          }
          out.push({ id, label, children: kids.map(k => ({ id: k, label: t.labels[k] })) });
        }
        return out;
      },

      async list(params, ctx) {
        const id = String(params.categoryId || '').trim() || 'all';
        if (id === 'all') return pageOf(await call({ ac: 'list', pg: cursorPage(params.cursor) }, ctx));
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');

        const t = await loadTree(ctx);
        if (hidden.has(id) || hidden.has(t.pidOf[id] || '')) {
          throw new hg.PluginError('INVALID_ARGUMENT', '这个分类不提供');
        }

        const kids = (t.kids[id] || []).filter(k => !hidden.has(k));
        if (!kids.length) {
          return pageOf(await call({ ac: 'list', t: id, pg: cursorPage(params.cursor) }, ctx));
        }

        // 父栏目：按子栏目顺序走。游标记「第几个子栏目:第几页」，翻完自动接下一个。
        let idx = 0;
        let pg = 1;
        const m = norm(params.cursor).match(/^c(\d+):(\d+)$/);
        if (m) {
          idx = Number(m[1]);
          pg = Number(m[2]);
        }
        if (idx >= kids.length) return { items: [], next: null };

        for (let hop = 0; hop <= kids.length; hop++) {
          const data = await call({ ac: 'list', t: kids[idx], pg }, ctx);
          const page = Number(data.page) || 1;
          const pageCount = Number(data.pagecount) || 1;
          const items = visible(data.list, hidden).map(toItem);
          if (items.length) {
            const out = { items };
            if (page < pageCount) out.next = `c${idx}:${page + 1}`;
            else if (idx + 1 < kids.length) out.next = `c${idx + 1}:1`;
            return out;
          }
          if (idx + 1 >= kids.length) return { items: [], next: null };
          idx += 1;
          pg = 1;
        }
        return { items: [], next: null };
      },
    },

    search: {
      async search(params, ctx) {
        const query = norm(params.query).trim();
        if (!query) return { items: [], next: null };
        return pageOf(await call({ ac: 'list', wd: query, pg: cursorPage(params.cursor) }, ctx));
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String(params.id || params.mediaId || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx);
        if (hidden.has(String(row.type_id)) || hidden.has(String(row.type_id_1))) {
          throw new hg.PluginError('NOT_FOUND', '这个栏目不提供');
        }
        const detail = toItem(row);
        const playlists = parsePlaylists(row);
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可用播放地址');
        detail.playlists = playlists;
        const total = playlists[0].episodes.length;
        if (total > 1) {
          detail.type = 'series';
          detail.episodeCount = total;
          detail.totalEpisodes = total;
        }
        const people = [];
        if (norm(row.vod_director)) people.push({ name: norm(row.vod_director), role: '导演' });
        if (norm(row.vod_actor)) {
          for (const name of norm(row.vod_actor).split(/[,，、\/]/).map(s => s.trim()).filter(Boolean).slice(0, 8)) {
            people.push({ name, role: '演员' });
          }
        }
        if (people.length) detail.people = people;
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = String(params.mediaId || params.id || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx);
        if (hidden.has(String(row.type_id)) || hidden.has(String(row.type_id_1))) {
          throw new hg.PluginError('NOT_FOUND', '这个栏目不提供');
        }
        const playlists = parsePlaylists(row);
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可用播放地址');
        const playlist = playlists.find(p => p.id === params.playlistId) || playlists[0];

        const wanted = norm(params.episodeId);
        let pos = playlist.episodes.findIndex(e => e.id === wanted);
        if (pos < 0) {
          const tail = wanted.match(/(\d+)$/);
          const n = tail ? Number(tail[1]) : NaN;
          if (Number.isInteger(n) && n >= 1 && n <= playlist.episodes.length) pos = n - 1;
        }
        if (pos < 0) pos = 0;
        const episode = playlist.episodes[pos];

        // 分享页那组是站点自己的播放页，应用内没有对应解析器，交给系统浏览器打开。
        if (!isDirect(episode.url)) {
          return {
            streams: [
              {
                url: episode.url,
                kind: 'external',
                label: `${episode.label} · 分享页`,
                external: { app: '浏览器', mime: 'text/html' },
              },
            ],
          };
        }

        // 探一次只为留证据，不拦播放。
        const probe = await probeManifest(hg, episode.url, ctx);
        if (!probe.ok) hg.log.warn('视频清单没探通', { url: episode.url, note: probe.note });

        return {
          streams: [
            {
              url: episode.url,
              kind: 'media',
              format: 'hls',
              label: episode.label,
            },
          ],
        };
      },
    },
  };
};
