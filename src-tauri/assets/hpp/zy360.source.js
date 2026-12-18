export const meta = {
  id: 'zy360.source',
  name: '360资源站',
  version: '1.0.1',
  mature: true,
  protocol: 1,
  kind: 'source',
  description:
    '360资源站（360zy.com）采集接口单文件数据源：首页分区、电影/连续剧/综艺/动漫/伦理片/短剧六大类共 47 个栏目、关键词搜索、详情与 m3u8 直连播放；7.6 万条片库，主用接口加 7 个同库镜像域名，取流探不通自动换线；父栏目自身不挂条目，按子栏目顺序接续翻页；不提供体育（17 及 NBA/足球/篮球 18、41、42），条目在列表、搜索、详情、取流四条路上都挡住；分片为明文 MPEG-TS，部分集数用 EXT-X-KEY 的 AES-128，宿主与播放器直取。',
  timeouts: { read: 20, playback: 25 },
  linkDomains: ['360zy.com'],
};

// 站点自己在首页公布的采集接口是 360zyzz.com，但实测它和主站**不是同一套编号**：
// 同一个 vod_id 在两边指向不同作品（110439 在 360zy.com 是 A 片、在 360zyzz.com 是 B 片）。
// 混用会让片库里已存的 id 解析错条目、集数和进度全串。所以 360zyzz.com 不进这份名单，
// 下面是逐个实测过「同 id 同片、同 total、同 class 表」的镜像，失败才换下一个。
const APIS = [
  'https://360zy.com/api.php/provide/vod/',
  'https://360zy1.com/api.php/provide/vod/',
  'https://360zy3.com/api.php/provide/vod/',
  'https://360zy6.com/api.php/provide/vod/',
  'https://360zy8.com/api.php/provide/vod/',
  'https://360zy9.com/api.php/provide/vod/',
  'https://360zy10.com/api.php/provide/vod/',
  'https://360zy.tv/api.php/provide/vod/',
];

// 首页每个父栏目取前两个子栏目交错排（父栏目自己 ac=detail&t=<父> 返回 0 条，
// 只能走子栏目）；改这个数字只影响首页首屏请求数。
// 体育一律不给：体育（17）连同 NBA（18）、足球（41）、篮球（42）。
// 父栏目编号和子栏目编号都列出来——上游 ac=detail 虽然带 type_id_1，
// 但条目也可能只挂父栏目（顶层栏目自己就是条目的 type_id），两条都判才不漏。
const HIDDEN_TYPES = new Set(['17', '18', '41', '42']);

const HOME_KIDS = 2;
const TODAY_HOURS = '24';
const TREE_TTL_MS = 30 * 60 * 1000;

const norm = s => (typeof s === 'string' ? s : '');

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

// 少数条目的封面直接指向豆瓣图床，那个站按 Referer 防盗链：不带 Referer 回 418、
// 带站点自己的 Referer 回 403、带豆瓣域名的 Referer 才 200。所以只给豆瓣的图挂请求头，
// 其它图床（站点自己的 :7788）照普通字符串给，免得无谓地多带一个头。
const DOUBAN_REFERER = 'https://movie.douban.com/';

function imageRefOf(raw) {
  const url = imageOf(raw);
  if (!url) return '';
  const host = (url.match(/^https:\/\/([^\/:]+)/i) || [])[1] || '';
  if (!host) return '';
  if (/(^|\.)doubanio\.com$|(^|\.)douban\.com$/i.test(host)) {
    return { url, headers: { referer: DOUBAN_REFERER } };
  }
  return url;
}

// 体育条的过滤：列表、搜索、父栏目走查共用这一处，避免各自漏写。
function visible(rows, hidden) {
  const out = [];
  for (const row of rows || []) {
    if (hidden.has(String(row.type_id)) || hidden.has(String(row.type_id_1))) continue;
    out.push(row);
  }
  return out;
}

// 栏目名一律读接口的 class 表，源码里只做名字归类，站点改名/加栏目不用动代码。
function typeFromLabels(leaf, parent) {
  const s = `${leaf} ${parent}`;
  if (/短剧|漫剧|微短/.test(s)) return 'short';
  if (/动漫|动画|番剧/.test(s)) return 'anime';
  if (/综艺|真人秀|脱口秀/.test(s)) return 'variety';
  if (/纪录/.test(s)) return 'documentary';
  if (/直播/.test(s)) return 'live';
  if (/剧/.test(s)) return 'series';
  if (/片|电影/.test(s)) return 'movie';
  return 'other';
}

const EPISODE_SPLIT = /\$+/;

function parseEpisodes(raw) {
  const out = [];
  for (const entry of norm(raw).split('#')) {
    const text = entry.trim();
    if (!text) continue;
    const at = text.search(EPISODE_SPLIT);
    const label = at > 0 ? text.slice(0, at).trim() : '';
    const url = (at > 0 ? text.slice(at).replace(/^\$+/, '') : text).trim();
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ label: label || String(out.length + 1), url });
  }
  return out;
}

function episodeCountOf(row) {
  const first = norm(row.vod_play_url).split('$$$')[0];
  let n = 0;
  for (const e of first.split('#')) if (e.includes('$')) n += 1;
  if (n > 0) return n;
  const serial = Number(norm(row.vod_serial).replace(/[^\d]/g, ''));
  return Number.isFinite(serial) && serial > 0 ? serial : 0;
}

// 备注形如「正片」「全17集」「更新至08集」，badge 只有 8 字符，长的压成短标签。
function badgeOf(remarks) {
  const text = norm(remarks).replace(/\s+/g, '');
  if (!text) return '';
  if (text.length <= 8) return text;
  const full = text.match(/全(\d+)集/);
  if (full) return `全${full[1]}集`;
  const upto = text.match(/更新至?(\d+)集/);
  if (upto) return `更至${upto[1]}集`;
  if (/更新/.test(text)) return '更新中';
  if (/完结|全集|已完/.test(text)) return '完结';
  if (/预告|花絮/.test(text)) return text.slice(0, 8);
  return '';
}

function statusOf(remarks) {
  const text = norm(remarks);
  if (/完结|全集|已完/.test(text)) return 'finished';
  if (/更新|连载/.test(text)) return 'ongoing';
  return undefined;
}

function timeOf(raw) {
  const text = norm(raw).trim();
  if (!text) return 0;
  const ms = Date.parse(text.replace(' ', 'T') + '+08:00');
  return Number.isFinite(ms) ? ms : 0;
}

function toItem(row, tree) {
  const labels = tree ? tree.labels : {};
  const leaf = norm(row.type_name) || labels[String(row.type_id)] || '';
  const parent = labels[String(row.type_id_1)] || '';
  const item = {
    id: String(row.vod_id),
    title: norm(row.vod_name).slice(0, 200),
    type: typeFromLabels(leaf, parent),
  };
  const cover = imageRefOf(row.vod_pic);
  if (cover) item.cover = cover;
  const tags = [];
  for (const raw of [leaf, row.vod_area, row.vod_lang, ...norm(row.vod_class).split(/[,，、\/]/)]) {
    const t = norm(raw).trim();
    if (t && t.length <= 30 && !tags.includes(t)) tags.push(t);
    if (tags.length >= 20) break;
  }
  if (tags.length) item.tags = tags;
  const score = Number(row.vod_score);
  if (Number.isFinite(score) && score > 0 && score <= 10) item.score = score;
  const year = Number(norm(row.vod_year).replace(/[^\d]/g, '').slice(0, 4));
  if (Number.isFinite(year) && year > 1900 && year < 2100) item.year = year;
  const badge = badgeOf(row.vod_remarks);
  if (badge) item.badge = badge;
  const status = statusOf(row.vod_remarks);
  if (status) item.status = status;
  const total = episodeCountOf(row);
  if (total > 1) {
    item.type = 'series';
    item.episodeCount = total;
  }
  const desc = plainText(row.vod_blurb) || plainText(row.vod_content);
  if (desc) item.description = desc.slice(0, 1000);
  const updated = timeOf(row.vod_time);
  if (updated) item.updatedAt = updated;
  return item;
}

function parsePlaylists(row) {
  const groups = norm(row.vod_play_url).split('$$$');
  const froms = norm(row.vod_play_from).split('$$$');
  const playlists = [];
  groups.forEach((group, gi) => {
    const episodes = parseEpisodes(group);
    if (!episodes.length) return;
    const flag = norm(froms[gi]) || '360zy';
    playlists.push({
      id: `p${playlists.length}`,
      label: flag === '360zy' ? 'M3U8直连' : flag,
      kind: 'main',
      episodes: episodes.map((ep, i) => ({
        id: `p${playlists.length}e${i}`,
        index: i + 1,
        label: ep.label,
        url: ep.url,
      })),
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
      maxBytes: 512 * 1024,
      signal: ctx.signal,
    });
    const body = norm(res.data);
    if (res.ok && body.trimStart().startsWith('#EXTM3U')) {
      return { ok: true, note: `HTTP ${res.status} 清单正常` };
    }
    return { ok: false, note: `HTTP ${res.status}${body ? ' ' + body.replace(/\s+/g, ' ').slice(0, 40) : ''}` };
  } catch (error) {
    if (error && error.code === 'CANCELLED') throw error;
    return { ok: false, note: (error && error.code) || String(error).slice(0, 40) };
  }
}

export default hg => {
  let tree = null;
  let pref = 0;
  const hidden = HIDDEN_TYPES;

  async function call(query, ctx) {
    let lastError = null;
    for (let hop = 0; hop < APIS.length; hop++) {
      const idx = (pref + hop) % APIS.length;
      try {
        const res = await hg.http.fetch({
          url: APIS[idx],
          query,
          responseType: 'json',
          headers: { Accept: 'application/json' },
          timeoutMs: 12000,
          retry: 0,
          signal: ctx.signal,
          cache: { ttlSec: 120, staleIfErrorSec: 600 },
        });
        if (!res.ok) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', `360资源站采集接口返回 ${res.status}`);
          continue;
        }
        const data = res.data;
        if (!data || typeof data !== 'object') {
          lastError = new hg.PluginError('UPSTREAM_CHANGED', '360资源站采集接口返回结构已变化');
          continue;
        }
        // 先看 code：接口拒绝时往往连 list 都不给，先判结构会把「拒绝」误报成「结构变了」。
        if (data.code !== undefined && Number(data.code) !== 1) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', norm(data.msg) || '360资源站拒绝了请求');
          continue;
        }
        if (!Array.isArray(data.list)) {
          lastError = new hg.PluginError('UPSTREAM_CHANGED', '360资源站采集接口返回结构已变化');
          continue;
        }
        pref = idx;
        return data;
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
      }
    }
    throw lastError || new hg.PluginError('UPSTREAM_ERROR', '360资源站采集接口不可用');
  }

  // 分类树跟着任何一次 ac=list 的响应走（class 表在根响应里），30 分钟重建一次。
  async function ensureTree(ctx) {
    if (tree && Date.now() - tree.at < TREE_TTL_MS) return tree;
    const data = await call({ ac: 'list', pg: 1 }, ctx);
    const classes = Array.isArray(data.class) ? data.class : [];
    if (!classes.length) throw new hg.PluginError('UPSTREAM_CHANGED', '采集接口未返回栏目表');
    const labels = {};
    const pidOf = {};
    const kids = {};
    for (const c of classes) {
      const id = String(c.type_id);
      labels[id] = norm(c.type_name);
      pidOf[id] = String(c.type_pid);
      if (String(c.type_pid) !== '0') (kids[String(c.type_pid)] = kids[String(c.type_pid)] || []).push(id);
    }
    const tops = classes
      .filter(c => String(c.type_pid) === '0' && !hidden.has(String(c.type_id)))
      .map(c => String(c.type_id));
    for (const id of Object.keys(kids)) kids[id] = kids[id].filter(k => !hidden.has(k));
    tree = { at: Date.now(), labels, pidOf, kids, tops };
    return tree;
  }

  function pageOf(data, t) {
    const page = Number(data.page) || 1;
    const pageCount = Number(data.pagecount) || 1;
    const items = visible(data.list, hidden).map(row => toItem(row, t));
    const out = { items };
    if (page < pageCount && items.length) out.next = String(page + 1);
    if (Number(data.total) > 0) out.total = Number(data.total);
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

  // 父栏目（电影/连续剧/…）自己不挂条目，按子栏目顺序接续翻页：
  // 游标记「第几个子栏目:第几页」，翻完自动接下一个子栏目。
  async function walkParent(tree, id, cursor, ctx, limit) {
    const kids = (tree.kids[id] || []).filter(k => tree.labels[k]);
    if (!kids.length) return null;
    let idx = 0;
    let pg = 1;
    const m = norm(cursor).match(/^c(\d+):(\d+)$/);
    if (m) {
      idx = Number(m[1]);
      pg = Number(m[2]);
    }
    if (idx >= kids.length) return { items: [], next: null };
    for (let hop = 0; hop < kids.length; hop++) {
      const data = await call({ ac: 'detail', t: kids[idx], pg }, ctx);
      const page = Number(data.page) || 1;
      const pageCount = Number(data.pagecount) || 1;
      const items = visible(data.list, hidden).map(row => toItem(row, tree));
      if (items.length) {
        const out = { items };
        if (page < pageCount) out.next = `c${idx}:${page + 1}`;
        else if (idx + 1 < kids.length) out.next = `c${idx + 1}:1`;
        else out.next = null;
        if (limit && items.length > limit) out.items = items.slice(0, limit);
        return out;
      }
      if (idx + 1 >= kids.length) return { items: [], next: null };
      idx += 1;
      pg = 1;
    }
    return { items: [], next: null };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const t = await ensureTree(ctx);
        const tops = t.tops.filter(id => t.labels[id]);
        const [today, ...rows] = await Promise.all([
          call({ ac: 'detail', h: TODAY_HOURS, pg: 1 }, ctx).catch(() => null),
          ...tops.map(top => {
            const kids = (t.kids[top] || []).filter(k => t.labels[k]).slice(0, HOME_KIDS);
            return Promise.all(kids.map(k => call({ ac: 'detail', t: k, pg: 1 }, ctx).catch(() => null)));
          }),
        ]);

        const sections = [];
        if (today && (today.list || []).length) {
          sections.push({
            id: 'today',
            title: '今日更新',
            layout: 'row',
            items: visible(today.list, hidden).map(row => toItem(row, t)),
            more: true,
          });
        }

        // 父栏目首屏：把前几个子栏目的第一页交错排，避免整屏只剩一个子栏目。
        rows.forEach((pages, i) => {
          const top = tops[i];
          const lists = pages.filter(Boolean).map(p => visible(p.list, hidden)).filter(l => l.length);
          if (!lists.length) return;
          const merged = [];
          const maxLen = Math.max(...lists.map(l => l.length));
          for (let k = 0; k < maxLen && merged.length < 24; k++) {
            for (const l of lists) if (l[k]) merged.push(l[k]);
          }
          sections.push({
            id: `c${top}`,
            title: t.labels[top],
            layout: 'row',
            items: merged.map(row => toItem(row, t)),
            more: true,
          });
        });
        if (!sections.length) {
          const latest = await call({ ac: 'detail', pg: 1 }, ctx);
          sections.push({
            id: 'latest',
            title: '最新更新',
            layout: 'row',
            items: visible(latest.list, hidden).map(row => toItem(row, t)),
            more: true,
          });
        }
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String(params.sectionId || '');
        const pg = cursorPage(params.cursor);
        const t = await ensureTree(ctx);
        if (id === 'today') return pageOf(await call({ ac: 'detail', h: TODAY_HOURS, pg }, ctx), t);
        if (id === 'latest') return pageOf(await call({ ac: 'detail', pg }, ctx), t);
        const m = id.match(/^c(\d+)$/);
        if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '未知的首页分区');
        if (hidden.has(m[1])) throw new hg.PluginError('INVALID_ARGUMENT', '这个分类不提供');
        if (t.kids[m[1]] && t.kids[m[1]].length) {
          const walked = await walkParent(t, m[1], params.cursor, ctx);
          if (walked) return walked;
        }
        return pageOf(await call({ ac: 'detail', t: m[1], pg }, ctx), t);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const t = await ensureTree(ctx);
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
        const t = await ensureTree(ctx);
        if (id === 'all') return pageOf(await call({ ac: 'detail', pg: cursorPage(params.cursor) }, ctx), t);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        if (!t.labels[id]) throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在');
        if (hidden.has(id)) throw new hg.PluginError('INVALID_ARGUMENT', '这个分类不提供');
        if (t.kids[id] && t.kids[id].length) {
          const walked = await walkParent(t, id, params.cursor, ctx);
          if (walked) return walked;
        }
        return pageOf(await call({ ac: 'detail', t: id, pg: cursorPage(params.cursor) }, ctx), t);
      },
    },

    search: {
      async search(params, ctx) {
        const query = norm(params.query).trim();
        if (!query) return { items: [], next: null };
        const t = await ensureTree(ctx);
        // pageOf 里统一过 visible()：搜索词命中体育栏目时不返回任何条目。
        return pageOf(await call({ ac: 'detail', wd: query, pg: cursorPage(params.cursor) }, ctx), t);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String(params.id || params.mediaId || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const [t, row] = await Promise.all([ensureTree(ctx), detailRow(id, ctx)]);
        if (hidden.has(String(row.type_id)) || hidden.has(String(row.type_id_1))) {
          throw new hg.PluginError('NOT_FOUND', '这个栏目不提供');
        }
        const detail = toItem(row, t);

        const playlists = parsePlaylists(row).map(p => ({
          id: p.id,
          label: p.label,
          kind: p.kind,
          episodes: p.episodes.map(({ id: epId, index, label }) => ({ id: epId, index, label })),
        }));
        // 真正的地址留在闭包外：resolvePlayback 会重新取一次详情，不依赖这里带过什么。
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可用播放地址');
        detail.playlists = playlists;
        const total = playlists[0].episodes.length;
        if (total > 1) {
          detail.type = 'series';
          detail.episodeCount = total;
          detail.totalEpisodes = total;
        }
        const people = [];
        if (norm(row.vod_director)) {
          for (const name of norm(row.vod_director).split(/[,，、\/]/).map(s => s.trim()).filter(Boolean).slice(0, 4)) {
            people.push({ name, role: '导演' });
          }
        }
        if (norm(row.vod_actor)) {
          for (const name of norm(row.vod_actor).split(/[,，、\/]/).map(s => s.trim()).filter(Boolean).slice(0, 10)) {
            people.push({ name, role: '演员' });
          }
        }
        if (people.length) detail.people = people;
        const content = plainText(row.vod_content);
        if (content && content.length > (detail.description || '').length) detail.description = content.slice(0, 1000);
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = String(params.mediaId || params.id || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx);
        // 上游体育还有几千条存量（收藏/历史里可能躺着老 id），详情不走列表，
        // 这里不挡的话从片库点进来照样能播。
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

        // 探一次只为留证据，不拦播放：清单探不通也照常交给播放器，
        // hls.js 自己会重试，宿主也还有自己的代理这条路。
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

      matchUrl(params) {
        const url = norm(params && params.url).trim();
        if (!url) return null;
        const m = url.match(/^https?:\/\/(?:[a-z0-9-]+\.)*360zy\d*\.(?:com|tv|net)\/voddetail\/(\d+)\.html/i);
        if (!m) return null;
        return { mediaId: m[1] };
      },
    },
  };
};
