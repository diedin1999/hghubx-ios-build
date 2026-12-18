export const meta = {
  id: 'iqiyizy.source',
  name: '爱奇艺资源站',
  version: '1.0.2',
  mature: true,
  protocol: 1,
  kind: 'source',
  description:
    '爱奇艺资源站（iqiyizy.com）采集接口单文件数据源：首页分区、电影/剧集/综艺/动漫分类树、关键词搜索、详情与 m3u8 直连播放；7 万条片库，父栏目按子栏目顺序走通全部条目。',
  timeouts: { read: 20, playback: 25 },
};

// 站点三个域名都挂着同一份接口（响应逐字节相同），主域名抽风时退到备用。
const APIS = [
  'https://iqiyizyapi.com/api.php/provide/vod/',
  'https://iqiyizy.com/api.php/provide/vod/',
];

// 只藏体育：体育（41）和它唯一的子栏目足球（42）。这两棵子树连同它们的条目
// 在全站列表、搜索与首页里一起过滤，分类树里也不出现。其余栏目照站点原样给出。
const HIDDEN_TYPES = new Set(['41', '42']);

// 首页每屏取一个体量够大的叶子栏目，栏目名一律读接口的 class 表，不在源码里写死。
const HOME_TYPES = ['15', '38', '34', '2', '43'];
const TODAY_HOURS = '24';

const TREE_TTL_MS = 30 * 60 * 1000;

const norm = s => (typeof s === 'string' ? s : '');

// 类型判定：先看叶子，再看父栏目。type_id_1 是父栏目编号。
const LEAF_TYPE = {
  5: 'anime', // 动漫电影
  24: 'documentary', // 记录片
  42: 'other', // 足球
  43: 'anime', // AI漫剧
};
const PARENT_TYPE = {
  7: 'movie',
  8: 'series',
  9: 'variety',
  40: 'anime',
  41: 'other',
  39: 'movie',
};

function typeOf(row) {
  const leaf = LEAF_TYPE[Number(row.type_id)];
  if (leaf) return leaf;
  const parent = PARENT_TYPE[Number(row.type_id_1)] || PARENT_TYPE[Number(row.type_id)];
  if (parent) return parent;
  const name = norm(row.type_name) || norm(row.vod_class);
  if (/动漫|动画|漫剧/.test(name)) return 'anime';
  if (/综艺/.test(name)) return 'variety';
  if (/纪录/.test(name)) return 'documentary';
  if (/剧/.test(name)) return 'series';
  if (/片|电影/.test(name)) return 'movie';
  return 'other';
}

function imageOf(raw) {
  const url = norm(raw).trim();
  if (!url) return '';
  if (url.startsWith('//')) return 'https:' + url;
  if (/^https?:\/\//i.test(url)) return url;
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

function visible(list) {
  const out = [];
  for (const row of list || []) {
    if (HIDDEN_TYPES.has(String(row.type_id))) continue;
    if (HIDDEN_TYPES.has(String(row.type_id_1))) continue;
    out.push(row);
  }
  return out;
}

function episodeCountOf(row) {
  const urls = norm(row.vod_play_url);
  if (!urls) return 0;
  const first = urls.split('$$$')[0] || '';
  return first.split('#').filter(x => x.includes('$')).length;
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
  for (const raw of [row.type_name, ...norm(row.vod_class).split(/[,，、\/]/)]) {
    const t = norm(raw).trim();
    if (t && t.length <= 30 && !tags.includes(t)) tags.push(t);
    if (tags.length >= 20) break;
  }
  if (tags.length) item.tags = tags;
  const score = Number(row.vod_score);
  if (Number.isFinite(score) && score > 0 && score <= 10) item.score = score;
  const year = Number(row.vod_year);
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

function flagLabel(flag) {
  const f = norm(flag).toLowerCase();
  if (f.includes('iqy')) return 'iQY线路';
  if (f.includes('m3u8')) return 'M3U8';
  return norm(flag) || '线路';
}

// vod_play_from / vod_play_url 用 $$$ 分组，组内用 # 分集，分集写成「名称$地址」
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
    playlists.push({ id: `p${gi}`, label: flagLabel(froms[gi]), episodes });
  });
  return playlists;
}

export default hg => {
  let tree = null;

  async function call(query, ctx) {
    let lastError = null;
    for (let i = 0; i < APIS.length; i++) {
      try {
        const res = await hg.http.fetch({
          url: APIS[i],
          query,
          responseType: 'json',
          headers: { Accept: 'application/json' },
          timeoutMs: 12000,
          retry: i === 0 ? 1 : 0,
          signal: ctx.signal,
          cache: { ttlSec: 180, staleIfErrorSec: 900 },
        });
        if (!res.ok) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', `爱奇艺资源站采集接口返回 ${res.status}`);
          continue;
        }
        const data = res.data;
        if (!data || typeof data !== 'object' || !Array.isArray(data.list)) {
          lastError = new hg.PluginError('UPSTREAM_CHANGED', '爱奇艺资源站采集接口返回结构已变化');
          continue;
        }
        if (Number(data.code) !== 1) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', norm(data.msg) || '爱奇艺资源站拒绝了请求');
          continue;
        }
        return data;
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
      }
    }
    throw lastError || new hg.PluginError('UPSTREAM_ERROR', '爱奇艺资源站采集接口不可用');
  }

  // 栏目树。父栏目本身几乎不挂条目（电影 3 条、连续剧 0 条），全部数据在叶子上，
  // 所以父栏目的浏览要按子栏目顺序走，见 list()。
  async function loadTree(ctx) {
    if (tree && Date.now() - tree.at < TREE_TTL_MS) return tree;
    const data = await call({ ac: 'list', pg: 1 }, ctx);
    const classes = Array.isArray(data.class) ? data.class : [];
    if (!classes.length) throw new hg.PluginError('UPSTREAM_CHANGED', '采集接口未返回栏目表');
    const labels = {};
    const pid = {};
    const kids = {};
    for (const c of classes) {
      const id = String(c.type_id);
      labels[id] = norm(c.type_name);
      pid[id] = String(c.type_pid);
    }
    for (const c of classes) {
      const id = String(c.type_id);
      const parent = String(c.type_pid);
      if (parent === '0' || HIDDEN_TYPES.has(id)) continue;
      if (HIDDEN_TYPES.has(parent)) continue;
      (kids[parent] = kids[parent] || []).push(id);
    }
    const tops = classes
      .filter(c => String(c.type_pid) === '0' && !HIDDEN_TYPES.has(String(c.type_id)))
      .map(c => String(c.type_id));
    tree = { at: Date.now(), labels, kids, tops };
    return tree;
  }

  function pageOf(data) {
    const page = Number(data.page) || 1;
    const pageCount = Number(data.pagecount) || 1;
    const items = visible(data.list).map(toItem);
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

        const wanted = HOME_TYPES.filter(id => !HIDDEN_TYPES.has(id) && labelOf(id));
        const [today, ...rows] = await Promise.all([
          call({ ac: 'detail', h: TODAY_HOURS, pg: 1 }, ctx).catch(() => null),
          ...wanted.map(id => call({ ac: 'detail', t: id, pg: 1 }, ctx).catch(() => null)),
        ]);

        const sections = [];
        const todayItems = today ? visible(today.list).map(toItem) : [];
        if (todayItems.length) {
          sections.push({ id: 'today', title: '今日更新', layout: 'row', items: todayItems, more: true });
        }
        rows.forEach((data, i) => {
          if (!data) return;
          const items = visible(data.list).map(toItem);
          if (!items.length) return;
          sections.push({ id: `t${wanted[i]}`, title: labelOf(wanted[i]), layout: 'row', items, more: true });
        });
        if (!sections.length) {
          const latest = await call({ ac: 'detail', pg: 1 }, ctx);
          sections.push({ id: 'latest', title: '最新更新', layout: 'row', items: visible(latest.list).map(toItem), more: true });
        }
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String(params.sectionId || '');
        const pg = cursorPage(params.cursor);
        if (id === 'today') return pageOf(await call({ ac: 'detail', h: TODAY_HOURS, pg }, ctx));
        if (id === 'latest') return pageOf(await call({ ac: 'detail', pg }, ctx));
        const m = id.match(/^t(\d+)$/);
        if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '未知的首页分区');
        return pageOf(await call({ ac: 'detail', t: m[1], pg }, ctx));
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const t = await loadTree(ctx);
        const out = [{ id: 'all', label: '最新更新' }];
        for (const id of t.tops) {
          const label = t.labels[id];
          if (!label) continue;
          const kids = (t.kids[id] || []).filter(k => t.labels[k]);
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
        if (id === 'all') return pageOf(await call({ ac: 'detail', pg: cursorPage(params.cursor) }, ctx));
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        if (HIDDEN_TYPES.has(id)) throw new hg.PluginError('INVALID_ARGUMENT', '这个分类不提供');

        const t = await loadTree(ctx);
        const kids = (t.kids[id] || []).filter(k => !HIDDEN_TYPES.has(k));
        if (!kids.length) {
          // 叶子栏目：直接按栏目取。
          return pageOf(await call({ ac: 'detail', t: id, pg: cursorPage(params.cursor) }, ctx));
        }

        // 父栏目：按子栏目顺序走。游标记「第几个子栏目:第几页」，一个子栏目翻完自动接下一个，
        // 全程不并发、不重排，保证翻页稳定且能走完全部条目。
        let idx = 0;
        let pg = 1;
        const m = norm(params.cursor).match(/^c(\d+):(\d+)$/);
        if (m) {
          idx = Number(m[1]);
          pg = Number(m[2]);
        }
        if (idx >= kids.length) return { items: [], next: null };

        const data = await call({ ac: 'detail', t: kids[idx], pg }, ctx);
        const page = Number(data.page) || 1;
        const pageCount = Number(data.pagecount) || 1;
        const items = visible(data.list).map(toItem);
        const out = { items };
        if (page < pageCount) out.next = `c${idx}:${page + 1}`;
        else if (idx + 1 < kids.length) out.next = `c${idx + 1}:1`;
        return out;
      },
    },

    search: {
      async search(params, ctx) {
        const query = norm(params.query).trim();
        if (!query) return { items: [], next: null };
        return pageOf(await call({ ac: 'detail', wd: query, pg: cursorPage(params.cursor) }, ctx));
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String(params.id || params.mediaId || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx);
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
        if (norm(row.vod_area)) detail.tags = [...new Set([...(detail.tags || []), norm(row.vod_area).slice(0, 30)])].slice(0, 20);
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = String(params.mediaId || params.id || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        // 分集地址按集号分别存放，整季换源时会被整体改写，所以不复用详情缓存。
        const row = await detailRow(id, ctx);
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

        return {
          streams: [
            {
              url: episode.url,
              kind: 'media',
              format: /\.m3u8($|\?)/i.test(episode.url) ? 'hls' : 'progressive',
              label: episode.label,
            },
          ],
        };
      },
    },
  };
};
