export const meta = {
  id: 'zuida.source',
  name: '最大资源',
  version: '1.0.1',
  protocol: 1,
  kind: 'source',
  description:
    '最大资源（zuida.xyz）：苹果CMS 采集接口直连 /api.php/provide/vod/，12.7 万条。接口的 class 数组是扁平的、不带父级字段，所以按站点自己的栏目结构分成电影/剧集/综艺/动漫/短剧等几个大栏，分类名仍然每次从接口现取。列表、详情全走 JSON；搜索走站内 ajax/suggest 取 id 再用 ids 回填，避开会弹验证码的网页搜索。播放是 v*.zuidazym3u8.com 上的直连 HLS，清单 METHOD=NONE、明文 TS 落在 snv*.tscjzy.com，无需请求头。体育目录不提供。镜像 www.zuidazy.co 与主站同库同 id，可换线。注意：站点对同一 IP 的连续接口请求很敏感（实测几十发/十秒就会被 Cloudflare 520 整站拦住一段时间），分栏就是为了别让分类页一口气打五十多个预览。',
  mature: true,
  linkDomains: ['zuida.xyz', 'zuidazy.co'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 15, playback: 20 },
};

const SITES = ['https://zuida.xyz', 'https://www.zuidazy.co'];
const API_PATH = '/api.php/provide/vod/';
const SUGGEST_PATH = '/index.php/ajax/suggest';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 体育目录按既定口径不提供：48 是父栏目，49/50 是它的篮球、足球，52 是斯诺克。
const HIDDEN_IDS = new Set(['48', '49', '50', '52']);
const HIDDEN_LABEL = /体育|篮球|足球|斯诺克/;

// 站点栏目结构：接口只给 (type_id, type_name)，没有父级字段。这里写的是分组关系，
// 名字全部从接口现取；没被任何大栏认领的分类不展示。
const GROUP_DEFS = [
  { id: 'g1', root: '1', fallback: '电影', kids: ['6', '7', '8', '9', '10', '11', '12', '20', '39', '62', '70', '71'] },
  { id: 'g2', root: '2', fallback: '剧集', kids: ['13', '14', '15', '16', '17', '18', '19', '23', '72'] },
  { id: 'g3', root: '3', fallback: '综艺', kids: ['25', '26', '27', '28', '47'] },
  { id: 'g4', root: '4', fallback: '动漫', kids: ['29', '30', '31', '44', '45'] },
  { id: 'g5', root: '54', fallback: '短剧', walkRoot: true, kids: ['63', '64', '65', '66', '67', '68', '69', '73', '75'] },
  { id: 'g6', root: '55', fallback: '伦理', walkRoot: true, kids: ['56', '57', '58', '59', '60', '61'] },
];
const GROUP_ROOTS = new Set(GROUP_DEFS.map(def => def.root));

// 首页分区优先挑这几个跨组的分类，顺序即展示顺序。
const PREFERRED = ['6', '13', '25', '30', '11', '64', '17', '29', '7', '69'];

const DETAIL_RE = /^https?:\/\/[^/]+\/(?:index\.php\/)?voddetail\/(\d+)\.html/i;
const API_DETAIL_RE = /[?&]ac=detail\b[^#]*[?&]ids=(\d+)/i;
const GROUP_CURSOR_RE = /^c(\d+):(\d+)$/;

const trim = s => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clamp = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const pageNo = cursor => {
  const n = Number(cursor);
  return Number.isInteger(n) && n > 0 ? n : 1;
};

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
  return trim(
    String(raw || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function playable(url) {
  return /^https?:\/\//i.test(url);
}

export default function (hg) {
  let cateCache = null;
  let groupIndex = null;
  let groupWalks = null;

  function hosts() {
    const cur = hg.endpoint && hg.endpoint.current;
    const primary =
      cur && typeof cur.url === 'string' && cur.url ? cur.url.replace(/\/+$/, '') : SITES[0];
    return [primary, ...SITES.filter(site => site !== primary)];
  }

  async function request(host, path, query, ctx, ttl) {
    const res = await hg.http.fetch({
      url: `${host}${path}`,
      query,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' },
      responseType: 'json',
      retry: 1,
      signal: ctx && ctx.signal,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 900 } } : {}),
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', `接口返回 ${res.status}`);
    return res.data;
  }

  // 主站失败换镜像：两个域同库同 id，换过去拿到的还是同一条。
  async function api(query, ctx, ttl) {
    let last = null;
    for (const host of hosts()) {
      try {
        const data = await request(host, API_PATH, query, ctx, ttl);
        if (!data || typeof data !== 'object') {
          throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的不是 JSON');
        }
        if (Number(data.code) !== 1) {
          throw new hg.PluginError('UPSTREAM_ERROR', trim(data.msg) || '接口拒绝了请求');
        }
        if (!Array.isArray(data.list)) {
          throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回缺少 list');
        }
        return data;
      } catch (e) {
        if (e instanceof hg.PluginError && e.code !== 'UPSTREAM_ERROR') throw e;
        last = e;
      }
    }
    throw last || new hg.PluginError('UPSTREAM_ERROR', '接口不可用');
  }

  async function suggest(query, ctx, ttl) {
    let last = null;
    for (const host of hosts()) {
      try {
        const data = await request(host, SUGGEST_PATH, { mid: '1', wd: query }, ctx, ttl);
        if (!data || typeof data !== 'object') {
          throw new hg.PluginError('UPSTREAM_CHANGED', '搜索接口返回异常');
        }
        return Array.isArray(data.list) ? data.list : [];
      } catch (e) {
        last = e;
      }
    }
    throw last || new hg.PluginError('UPSTREAM_ERROR', '搜索接口不可用');
  }

  function buildTree(rows) {
    const byId = new Map();
    for (const row of rows) {
      const id = trim(String(row && row.type_id != null ? row.type_id : ''));
      const label = trim(row && row.type_name);
      if (!id || !label) continue;
      if (HIDDEN_IDS.has(id) || HIDDEN_LABEL.test(label)) continue;
      if (!byId.has(id)) byId.set(id, clamp(label, 30));
    }
    if (!byId.size) throw new hg.PluginError('UPSTREAM_CHANGED', '接口没有返回分类');

    const claimed = new Set(GROUP_ROOTS);
    const tree = [];
    const index = new Map();
    const walks = new Map();
    for (const def of GROUP_DEFS) {
      const kids = [];
      for (const kid of def.kids) {
        const label = byId.get(kid);
        if (!label || claimed.has(kid)) continue;
        claimed.add(kid);
        kids.push({ id: kid, label });
      }
      if (!kids.length) continue;
      const title = byId.get(def.root) || def.fallback;
      const node = { id: def.id, label: clamp(title, 30), children: kids };
      tree.push(node);
      index.set(def.id, node);
      // 54/55 本身就是有内容的栏目（同时又是这一栏的名字），挂在组头但不作为子栏目重复列出。
      const seq = kids.map(kid => kid.id);
      if (def.walkRoot && def.root && byId.has(def.root)) seq.unshift(def.root);
      walks.set(def.id, seq);
    }

    if (!tree.length) throw new hg.PluginError('UPSTREAM_CHANGED', '接口没有返回分类');
    return { tree, index, walks };
  }

  async function ensureCategories(ctx) {
    if (cateCache) return cateCache;
    const data = await api({ ac: 'list', pg: '1' }, ctx, 1800);
    const rows = Array.isArray(data.class) ? data.class : [];
    const built = buildTree(rows);
    cateCache = built.tree;
    groupIndex = built.index;
    groupWalks = built.walks;
    return cateCache;
  }

  async function ensureGroups(ctx) {
    await ensureCategories(ctx);
    return { index: groupIndex || new Map(), walks: groupWalks || new Map() };
  }

  function leafIds(ctx) {
    return ensureCategories(ctx).then(tree => {
      const out = [];
      for (const node of tree) for (const kid of node.children || []) out.push(kid.id);
      return out;
    });
  }

  function hidden(row) {
    const id = trim(String(row && row.type_id != null ? row.type_id : ''));
    if (HIDDEN_IDS.has(id)) return true;
    return HIDDEN_LABEL.test(trim(row && row.type_name));
  }

  function typeOf(row) {
    const name = trim(row && row.type_name);
    const parent = trim(String(row && row.type_id_1 != null ? row.type_id_1 : ''));
    if (/纪录片|科普/.test(name)) return 'documentary';
    if (/演唱会|音乐现场/.test(name)) return 'live';
    if (/短剧|爽剧|漫剧|女频|仙侠|穿越|悬疑|都市|擦边/.test(name)) return 'short';
    if (/动漫|动画/.test(name)) return 'anime';
    if (/综艺/.test(name)) return 'variety';
    if (parent === '2') return 'series';
    if (parent === '3') return 'variety';
    if (parent === '4') return 'anime';
    if (parent === '54') return 'short';
    return 'movie';
  }

  // 单集作品才做画质角标；多集作品的进度已经由 episodeCount 表达。
  function badgeOf(raw) {
    const text = trim(raw);
    if (!text) return '';
    let m = text.match(/^更新?(HD|TC|TS|BD|4K|抢先版)$/);
    if (m) return m[1];
    m = text.match(/^(HD|TC|TS|BD|4K|预告片)$/);
    if (m) return m[1];
    m = text.match(/^更新第(\d+)集$/);
    if (m) return clamp(`更新${m[1]}集`, 8);
    m = text.match(/^全(\d+)集$/);
    if (m) return clamp(`全${m[1]}集`, 8);
    m = text.match(/^更新第(\d+)期/);
    if (m) return clamp(`第${m[1]}期`, 8);
    return clamp(text, 8);
  }

  function playlistsOf(row) {
    const froms = trim(row && row.vod_play_from).split('$$$');
    const groups = trim(row && row.vod_play_url).split('$$$');
    const out = [];
    groups.forEach((raw, gi) => {
      const text = trim(raw);
      if (!text) return;
      const episodes = [];
      const seen = new Set();
      for (const chunk of text.split('#')) {
        const one = chunk.trim();
        if (!one) continue;
        const at = one.indexOf('$');
        const name = at >= 0 ? trim(one.slice(0, at)) : '';
        const url = at >= 0 ? trim(one.slice(at + 1)) : one;
        if (!playable(url) || seen.has(url)) continue;
        seen.add(url);
        const n = episodes.length + 1;
        episodes.push({
          id: `e${n}`,
          index: n,
          episodeNumber: n,
          label: clamp(name || (episodes.length ? `第${n}集` : '正片'), 200),
          url,
        });
      }
      if (!episodes.length) return;
      out.push({ from: trim(froms[gi]) || (gi === 0 ? '正片' : `线路${gi + 1}`), episodes });
    });
    return out;
  }

  function itemOf(row) {
    const id = trim(String(row && row.vod_id != null ? row.vod_id : ''));
    const title = trim(row && row.vod_name);
    if (!id || !title) return null;
    const item = { id, title: clamp(title, 200), type: typeOf(row) };
    const cover = imageOf(row.vod_pic);
    if (cover) item.cover = cover;
    const backdrop = imageOf(row.vod_pic_thumb || row.vod_pic_slide);
    if (backdrop && backdrop !== cover) item.backdrop = backdrop;
    const year = Number(row.vod_year);
    if (Number.isInteger(year) && year > 1900 && year < 2200) item.year = year;
    const score = Number(row.vod_score);
    if (Number.isFinite(score) && score > 0 && score <= 10) {
      item.score = Math.round(score * 10) / 10;
    }
    const tags = [];
    for (const raw of [row.type_name, ...trim(row.vod_area).split(/[,，、\/]/)]) {
      const one = trim(raw);
      if (one && !tags.includes(one)) tags.push(clamp(one, 30));
      if (tags.length >= 12) break;
    }
    if (tags.length) item.tags = tags;
    const lists = playlistsOf(row);
    const count = lists.length ? lists[0].episodes.length : 0;
    if (count > 1) item.episodeCount = count;
    if (count <= 1) {
      const badge = badgeOf(row.vod_remarks);
      if (badge) item.badge = badge;
    }
    const updated = stampOf(row.vod_time);
    if (updated > 0) item.updatedAt = updated;
    const blurb = plainText(row.vod_blurb);
    if (blurb) item.description = clamp(blurb, 5000);
    return item;
  }

  function pageOf(data, cursor) {
    const page = Number(data.page) || pageNo(cursor);
    const pages = Number(data.pagecount) || 0;
    const items = [];
    const seen = new Set();
    for (const row of data.list) {
      if (hidden(row)) continue;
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

  // 大栏是把几个子栏目按固定顺序接起来：游标 c<第几个子栏目>:<页码>，
  // 一个子栏目翻完自动走到下一个，宿主只看到一条连续的列表。
  async function walkGroup(groupId, ctx, cursor) {
    const { walks } = await ensureGroups(ctx);
    const seq = walks.get(groupId);
    if (!seq || !seq.length) throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
    let idx = 0;
    let page = 1;
    const hit = trim(String(cursor || '')).match(GROUP_CURSOR_RE);
    if (hit) {
      idx = Number(hit[1]);
      page = Number(hit[2]);
    }
    for (let hop = 0; hop < 6 && idx < seq.length; hop++) {
      const data = await api({ ac: 'detail', t: seq[idx], pg: String(page) }, ctx, 300);
      const out = pageOf(data, page);
      const pages = Number(data.pagecount) || 0;
      let next = null;
      if (pages > page) next = `c${idx}:${page + 1}`;
      else if (idx + 1 < seq.length) next = `c${idx + 1}:1`;
      if (out.items.length || !next) return { items: out.items, next };
      const hopHit = next.match(GROUP_CURSOR_RE);
      idx = Number(hopHit[1]);
      page = Number(hopHit[2]);
    }
    return { items: [], next: null };
  }

  async function listLeaf(id, ctx, cursor) {
    const cats = await leafIds(ctx);
    if (!cats.includes(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
    return listPage({ ac: 'detail', t: id }, ctx, cursor);
  }

  async function detailRow(id, ctx, ttl) {
    const data = await api({ ac: 'detail', ids: id }, ctx, ttl);
    const row = (data.list || []).find(one => trim(String(one.vod_id)) === id) || null;
    if (!row) throw new hg.PluginError('NOT_FOUND', '内容不存在或已下架');
    if (hidden(row)) throw new hg.PluginError('NOT_FOUND', '该分类未提供');
    return row;
  }

  return {
    endpoints: {
      list() {
        return [
          { id: 'main', label: '主站', url: SITES[0] },
          { id: 'mirror', label: '备用线路', url: SITES[1] },
        ];
      },
    },

    home: {
      async getSections(params, ctx) {
        const cats = await ensureCategories(ctx);
        const known = new Set();
        for (const node of cats) for (const kid of node.children || []) known.add(kid.id);
        let want = PREFERRED.filter(id => known.has(id)).slice(0, 8);
        if (want.length < 5) {
          want = [];
          for (const node of cats) for (const kid of node.children || []) {
            if (want.length < 8 && !want.includes(kid.id)) want.push(kid.id);
          }
        }
        const [latest, ...rows] = await Promise.all([
          api({ ac: 'detail', pg: '1' }, ctx, 300),
          ...want.map(id => api({ ac: 'detail', t: id, pg: '1' }, ctx, 300).catch(() => null)),
        ]);
        const sections = [];
        const newest = pageOf(latest, 1).items.slice(0, 24);
        if (newest.length) {
          sections.push({ id: 'new', title: '最近更新', layout: 'banner', items: newest });
        }
        const titles = new Map();
        for (const node of cats) for (const kid of node.children || []) titles.set(kid.id, kid.label);
        rows.forEach((data, i) => {
          if (!data || sections.length >= 9) return;
          const title = titles.get(want[i]);
          if (!title) return;
          const items = pageOf(data, 1).items.slice(0, 24);
          if (items.length < 3) return;
          sections.push({
            id: `c${want[i]}`,
            title,
            layout: sections.length ? 'grid' : 'banner',
            items,
          });
        });
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有可用分区');
        return { items: sections.slice(0, 9), next: null };
      },

      async listSection(params, ctx) {
        const id = trim(params && params.sectionId);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        if (id === 'new') return listPage({ ac: 'detail' }, ctx, params && params.cursor, 300);
        const hit = id.match(/^c(\d+)$/);
        if (!hit) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        if (HIDDEN_IDS.has(hit[1])) throw new hg.PluginError('INVALID_ARGUMENT', '该分类未提供');
        return listLeaf(hit[1], ctx, params && params.cursor);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return ensureCategories(ctx);
      },

      async list(params, ctx) {
        const id = trim(params && params.categoryId);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        const { index } = await ensureGroups(ctx);
        if (index.has(id)) return walkGroup(id, ctx, params && params.cursor);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        if (HIDDEN_IDS.has(id)) throw new hg.PluginError('INVALID_ARGUMENT', '该分类未提供');
        return listLeaf(id, ctx, params && params.cursor);
      },
    },

    search: {
      // 网页搜索要过验证码，接口的 wd 又不生效；能用的只有 ajax/suggest：
      // 先拿一串 id，再用 ac=detail&ids= 一次回填成完整条目。
      async search(params, ctx) {
        const query = trim(params && params.query);
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '搜索词不能为空');
        const rows = await suggest(query, ctx, 300);
        const ids = [];
        for (const row of rows) {
          const id = trim(String(row && row.id != null ? row.id : ''));
          if (/^\d+$/.test(id) && !ids.includes(id)) ids.push(id);
          if (ids.length >= 20) break;
        }
        if (!ids.length) return { items: [], next: null };
        const data = await api({ ac: 'detail', ids: ids.join(',') }, ctx, 120);
        const items = [];
        const seen = new Set();
        for (const id of ids) {
          const row = (data.list || []).find(one => trim(String(one.vod_id)) === id);
          if (!row || hidden(row)) continue;
          const item = itemOf(row);
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        return { items, next: null };
      },

      async suggest(params, ctx) {
        const query = trim(params && params.query);
        if (!query) return [];
        const rows = await suggest(query, ctx, 300);
        const out = [];
        for (const row of rows) {
          const name = trim(row && row.name);
          if (name && !out.includes(name)) out.push(clamp(name, 60));
          if (out.length >= 10) break;
        }
        return out;
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(params && params.id);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx, 300);
        const base = itemOf(row);
        if (!base) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的作品缺少标题');
        const lists = playlistsOf(row);
        if (!lists.length) throw new hg.PluginError('CONTENT_LOCKED', '这部没有可播放的地址');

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

        detail.playlists = lists.slice(0, 20).map((one, i) => ({
          id: `p${i + 1}`,
          label: clamp(one.from, 200),
          kind: i === 0 ? 'main' : 'other',
          episodes: one.episodes.map(({ url, ...rest }) => rest),
        }));
        const total = lists[0].episodes.length;
        if (total > 1) {
          if (detail.type === 'movie') detail.type = 'series';
          detail.episodeCount = total;
          detail.totalEpisodes = total;
        } else {
          detail.episodeCount = 1;
        }
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = trim(params && params.mediaId);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx, 0);
        const lists = playlistsOf(row);
        if (!lists.length) throw new hg.PluginError('CONTENT_LOCKED', '这部没有可播放的地址');
        const wanted = Number((trim(params && params.episodeId).match(/^e(\d+)$/) || [])[1] || 0);
        const episode = lists[0].episodes[(wanted > 0 ? wanted : 1) - 1] || lists[0].episodes[0];
        if (!episode) throw new hg.PluginError('CONTENT_LOCKED', '这一集没有可播放的地址');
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
        if (!raw) return null;
        const page = raw.match(DETAIL_RE);
        if (page) return { mediaId: page[1] };
        const viaApi = raw.match(API_DETAIL_RE);
        if (viaApi) return { mediaId: viaApi[1] };
        return null;
      },
    },
  };
}
