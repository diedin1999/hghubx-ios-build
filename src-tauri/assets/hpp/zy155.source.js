export const meta = {
  id: 'zy155.source',
  name: '155资源站',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  description:
    '155资源站采集接口单文件数据源：首页分区、24 个栏目、关键词搜索、详情与 m3u8 直连播放；19 万条片库，分发域名互为镜像，取流探不通自动换线。',
  timeouts: { read: 20, playback: 25 },
};

// 站点自己的「接口总览」给了主用与备用两个等价域名，主接口抽风时切备用。
const APIS = [
  'https://155api.com/api.php/provide/vod/',
  'https://www.155api.com/api.php/provide/vod/',
];

// 首页固定取几屏栏目；栏目名一律用接口返回的 class，源码里只留数字编号，
// 站点改名、加栏目都不用动代码。
const HOME_TYPES = ['10', '9', '33', '38'];
const TODAY_HOURS = '24';

const norm = s => (typeof s === 'string' ? s : '');

function imageOf(raw) {
  const url = norm(raw).trim();
  if (!url) return '';
  if (url.startsWith('//')) return 'https:' + url;
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return 'https://155p261111.com' + url;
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

function toItem(row) {
  const item = {
    id: String(row.vod_id),
    title: norm(row.vod_name).slice(0, 200),
    type: 'short',
  };
  const cover = imageOf(row.vod_pic);
  if (cover) item.cover = cover;
  const tags = [row.type_name, row.vod_area, row.vod_lang].map(norm).filter(Boolean);
  if (tags.length) item.tags = tags.slice(0, 4);
  const score = Number(row.vod_score);
  if (Number.isFinite(score) && score > 0 && score <= 10) item.score = score;
  const year = Number(row.vod_year);
  if (Number.isFinite(year) && year > 1900 && year < 2100) item.year = year;
  // 这个站一条作品就是一个整片，vod_serial 基本恒为 1；真出现多集按剧集渲染，
  // 否则宿主会按单片展示，选集列表出不来。
  const serial = Number(row.vod_serial);
  if (Number.isFinite(serial) && serial > 1) {
    item.type = 'series';
    item.episodeCount = serial;
  }
  const badge = norm(row.vod_remarks);
  if (badge && !item.episodeCount) item.badge = badge.slice(0, 8);
  const desc = plainText(row.vod_blurb) || plainText(row.vod_content);
  if (desc) item.description = desc.slice(0, 300);
  return item;
}

function flagLabel(flag) {
  const f = norm(flag).toLowerCase();
  if (f.includes('155')) return '155线路';
  if (f.includes('m3u8')) return 'M3U8';
  return norm(flag) || '线路';
}

// vod_play_from / vod_play_url 用 $$$ 分组，组内用 # 分集，分集写成「名称$地址」
function parsePlaylists(row) {
  const froms = norm(row.vod_play_from).split('$$$').filter(Boolean);
  const groups = norm(row.vod_play_url).split('$$$');
  const playlists = [];
  groups.forEach((group, gi) => {
    const episodes = group
      .split('#')
      .map(s => s.trim())
      .filter(Boolean)
      .map((entry, ei) => {
        const at = entry.indexOf('$');
        const label = at > 0 ? entry.slice(0, at) : String(ei + 1);
        const url = at > 0 ? entry.slice(at + 1) : entry;
        if (!/^https?:\/\//i.test(url)) return null;
        return { id: `p${gi}e${ei}`, index: ei + 1, label: label.trim() || String(ei + 1), url };
      })
      .filter(Boolean);
    if (!episodes.length) return;
    playlists.push({ id: `p${gi}`, label: flagLabel(froms[gi]), episodes });
  });
  return playlists;
}

// v155p.com 的数字子域指向同一份存储：实测 8 个域名对同一 /日期/目录/index.m3u8
// 全部 200 且响应体逐字节一致，所以取流探不通时换数字前缀重试即可，不必重新找地址。
const MIRROR_NUMBERS = ['2603', '2604', '2605', '2607', '2609', '2610', '2611', '2612'];

function mirrorsOf(url) {
  const m = norm(url).match(/^(https?:\/\/)(\d+)\.v155p\.com(\/.*)$/i);
  if (!m) return [];
  return MIRROR_NUMBERS.map(n => `${m[1]}${n}.v155p.com${m[3]}`).filter(u => u !== url);
}

async function probeStream(hg, url, ctx) {
  try {
    const res = await hg.http.fetch({
      url,
      responseType: 'text',
      timeoutMs: 7000,
      maxBytes: 256 * 1024,
      retry: 0,
      signal: ctx.signal,
    });
    return res.ok && norm(res.data).trimStart().startsWith('#EXTM3U');
  } catch (error) {
    if (error && error.code === 'CANCELLED') throw error;
    return false;
  }
}

export default hg => {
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
          cache: { ttlSec: 120, staleIfErrorSec: 900 },
        });
        if (!res.ok) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', `155资源站采集接口返回 ${res.status}`);
          continue;
        }
        const data = res.data;
        if (!data || typeof data !== 'object' || !Array.isArray(data.list)) {
          lastError = new hg.PluginError('UPSTREAM_CHANGED', '155资源站采集接口返回结构已变化');
          continue;
        }
        if (Number(data.code) !== 1) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', norm(data.msg) || '155资源站拒绝了请求');
          continue;
        }
        return data;
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
      }
    }
    throw lastError || new hg.PluginError('UPSTREAM_ERROR', '155资源站采集接口不可用');
  }

  function pageOf(data) {
    const page = Number(data.page) || 1;
    const pageCount = Number(data.pagecount) || 1;
    const out = { items: (data.list || []).map(toItem) };
    if (page < pageCount) out.next = String(page + 1);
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
        const base = await call({ ac: 'list', pg: 1 }, ctx);
        const classes = Array.isArray(base.class) ? base.class : [];
        const labelOf = id => {
          const hit = classes.find(c => String(c.type_id) === String(id));
          return norm(hit && hit.type_name);
        };

        const wanted = HOME_TYPES.filter(id => labelOf(id));

        const [today, ...rows] = await Promise.all([
          call({ ac: 'detail', h: TODAY_HOURS, pg: 1 }, ctx).catch(() => null),
          ...wanted.map(id => call({ ac: 'list', t: id, pg: 1 }, ctx).catch(() => null)),
        ]);

        // 「今日更新」是站点自己的头条指标（首页写着「今日更新 N 部」），它本身就包含
        // 最新 20 条，所以只放这一条、不再重复一屏「最新更新」；24 小时内没更新时
        // 才退回到全站最新。
        const sections = [];
        if (today && (today.list || []).length) {
          sections.push({ id: 'today', title: '今日更新', layout: 'row', items: today.list.map(toItem), more: true });
        } else {
          sections.push({ id: 'latest', title: '最新更新', layout: 'row', items: (base.list || []).map(toItem), more: true });
        }
        rows.forEach((data, i) => {
          if (!data || !(data.list || []).length) return;
          sections.push({
            id: `t${wanted[i]}`,
            title: labelOf(wanted[i]),
            layout: 'row',
            items: data.list.map(toItem),
            more: true,
          });
        });
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String(params.sectionId || '');
        const pg = cursorPage(params.cursor);
        if (id === 'latest') return pageOf(await call({ ac: 'detail', pg }, ctx));
        if (id === 'today') return pageOf(await call({ ac: 'detail', h: TODAY_HOURS, pg }, ctx));
        const m = id.match(/^t(\d+)$/);
        if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '未知的首页分区');
        return pageOf(await call({ ac: 'detail', t: m[1], pg }, ctx));
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const data = await call({ ac: 'list', pg: 1 }, ctx);
        const classes = Array.isArray(data.class) ? data.class : [];
        const out = [{ id: 'all', label: '最新更新' }];
        for (const c of classes) {
          if (Number(c.type_pid) !== 0) continue;
          const label = norm(c.type_name);
          if (!label) continue;
          out.push({ id: String(c.type_id), label });
        }
        if (out.length < 2) throw new hg.PluginError('UPSTREAM_CHANGED', '采集接口未返回栏目表');
        return out;
      },

      async list(params, ctx) {
        const id = String(params.categoryId || '').trim() || 'all';
        const pg = cursorPage(params.cursor);
        if (id === 'all') return pageOf(await call({ ac: 'detail', pg }, ctx));
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        return pageOf(await call({ ac: 'detail', t: id, pg }, ctx));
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
        // 播放地址会被站长整体替换，这里不复用详情缓存，每次按 ids 取最新。
        const row = await detailRow(id, ctx);
        const playlists = parsePlaylists(row);
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可用播放地址');
        const playlist = playlists.find(p => p.id === params.playlistId) || playlists[0];

        // 分集可能被重排，宿主持有的 episodeId 未必还能命中：按编号退，再不行退回第一集，
        // 别把「分集找不到」当播放失败甩给用户。
        const wanted = norm(params.episodeId);
        let pos = playlist.episodes.findIndex(e => e.id === wanted);
        if (pos < 0) {
          const tail = wanted.match(/(\d+)$/);
          const n = tail ? Number(tail[1]) : NaN;
          if (Number.isInteger(n) && n >= 1 && n <= playlist.episodes.length) pos = n - 1;
        }
        if (pos < 0) pos = 0;
        const episode = playlist.episodes[pos];

        const stream = {
          url: episode.url,
          kind: 'media',
          format: /\.m3u8($|\?)/i.test(episode.url) ? 'hls' : 'progressive',
          label: episode.label,
        };

        // 探测只用来找可用镜像，不拿它拦播放：本机探不通不等于客户端播不了，
        // 宿主的播放器自带重试与 refresh。
        if (await probeStream(hg, stream.url, ctx)) return { streams: [stream] };
        const alts = mirrorsOf(stream.url);
        if (alts.length) {
          const hit = (await Promise.all(alts.map(alt => probeStream(hg, alt, ctx).then(ok => (ok ? alt : null))))).find(Boolean);
          if (hit) return { streams: [{ ...stream, url: hit }] };
        }
        return { streams: [stream] };
      },
    },
  };
};
