'use strict';

/**
 * نکست‌مووی — منبع پنجم کاتالوگ (mihan-cdn.com)
 * API با توکن مهمان کار می‌کند؛ توکن خودمان را می‌سازیم و ذخیره می‌کنیم.
 * رسانه روی s200.cdn123.ir است که زنجیرهٔ TLS ناقص دارد، پس برای همین
 * میزبان‌های تأییدشده TLS را نرم می‌گیریم و ریدایرکت را دستی دنبال می‌کنیم.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const NM_BASE = process.env.NEXTMOVIE_BASE || 'https://mihan-cdn.com/api/';
const APP_UA = 'okhttp/5.5.0';
const PLATFORM = 'android/13';
const MEDIA_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* میزبان‌های رسانه؛ فقط دامنه‌های خود سرویس و دامنه‌هایی که در پاسخ
   API دیده شده‌اند مجازند (ورودی کاربر هاست تازه اضافه نمی‌کند). */
const MEDIA_SUFFIX = ['cdn123.ir', 'pishtazmovie.ir', 'mihan-cdn.com', 'farsiland.buzz'];
const dynamicHosts = new Map();

function rememberHost(value) {
  if (!value) return;
  if (typeof value === 'string') {
    if (!/^https:\/\//i.test(value)) return;
    try {
      const host = new URL(value).hostname.toLowerCase();
      dynamicHosts.set(host, Date.now() + 6 * 3600e3);
      if (dynamicHosts.size > 400) {
        const now = Date.now();
        for (const [h, exp] of dynamicHosts) if (exp <= now) dynamicHosts.delete(h);
      }
    } catch (e) {}
    return;
  }
  if (Array.isArray(value)) { value.forEach(rememberHost); return; }
  if (typeof value === 'object') for (const k of Object.keys(value)) rememberHost(value[k]);
}

function mediaAllowed(target) {
  try {
    const u = new URL(target);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (MEDIA_SUFFIX.some((d) => host === d || host.endsWith('.' + d))) return true;
    const exp = dynamicHosts.get(host);
    return !!(exp && exp > Date.now());
  } catch (e) {
    return false;
  }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status || 502;
  }
}

/* ---------------- توکن مهمان ---------------- */

const STATE_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZCodeUI');
const STATE_FILE = path.join(STATE_DIR, 'nextmovie.json');

let state = loadState();
let tokenPromise = null;

function loadState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { deviceId: j.deviceId || '', token: j.token || '' };
  } catch (e) {
    return { deviceId: '', token: '' };
  }
}

function saveState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state), { mode: 0o600 });
  } catch (e) {}
}

async function ensureToken(force) {
  if (!force && state.token) return state.token;
  if (tokenPromise) return tokenPromise;
  tokenPromise = (async () => {
    // روی Netlify دیسک نیست، پس هر اجرای سرد توکن تازه می‌ساخت. با
    // NEXTMOVIE_DEVICE_ID همهٔ instance ها یک مهمان واحد دارند.
    const deviceId = process.env.NEXTMOVIE_DEVICE_ID || state.deviceId ||
      ('nmx-' + crypto.randomBytes(10).toString('hex'));
    const data = await apiFetch('auth/guest-token', {
      method: 'POST',
      auth: false,
      retry: false,
      body: {
        device_id: deviceId,
        meta_data: { brand: 'samsung', device: 'SM-G973F', model: 'SM-G973F', os_version: '13' },
      },
    });
    const token = data && data.token;
    if (!token) throw new ApiError('توکن مهمان نکست‌مووی دریافت نشد');
    state = { deviceId, token };
    saveState();
    return token;
  })();
  try {
    return await tokenPromise;
  } finally {
    tokenPromise = null;
  }
}

async function apiFetch(pathname, opts) {
  opts = opts || {};
  const method = opts.method || 'GET';
  const auth = opts.auth !== false;
  const retry = opts.retry !== false;
  const token = auth ? await ensureToken() : '';

  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Platform: PLATFORM,
    'User-Agent': APP_UA,
  };
  if (token) headers.Authorization = 'Bearer ' + token;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    res = await fetch(NM_BASE + pathname, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new ApiError('ارتباط با نکست‌مووی برقرار نشد');
  } finally {
    clearTimeout(timer);
  }

  if ((res.status === 401 || res.status === 403) && auth && retry) {
    try { await res.text(); } catch (e) {}
    await ensureToken(true);
    return apiFetch(pathname, { method, body: opts.body, auth, retry: false });
  }

  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new ApiError('پاسخ نکست‌مووی معتبر نبود');
  }
  if (!res.ok || json.success === false) {
    throw new ApiError(json.message || ('خطای نکست‌مووی (' + res.status + ')'),
      res.status === 404 ? 404 : 502);
  }
  return json.data;
}

/* ---------------- نرمال‌سازی ---------------- */

const cache = new Map();
const TTL = {
  home: 5 * 60e3,
  search: 60e3,
  detail: 10 * 60e3,
  links: 5 * 60e3,
  seasons: 5 * 60e3,
  banners: 30 * 60e3,
};

function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.v);
  return fn().then((v) => {
    if (cache.size > 240) cache.clear();
    cache.set(key, { t: Date.now(), v });
    return v;
  });
}

function cleanTitle(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

function card(m) {
  return {
    id: m.id,
    type: m.type || 'movie',
    title: cleanTitle(m.title),
    year: Number(m.year) || 0,
    poster: m.poster || '',
    imdb: m.imdb_rating || '',
    dubbed: !!m.is_dubbed,
    sub: m.sub_status || '',
  };
}

function faList(value) {
  if (!value) return [];
  return String(value).split(/[,،|]+/).map((s) => s.trim()).filter(Boolean);
}

/** توضیحات API چند خط «کلید: مقدار» است؛ همان‌ها را به فیلد تبدیل می‌کنیم. */
function parseDescription(raw) {
  const out = { genres: [], cast: [] };
  const lines = String(raw || '').replace(/\r/g, '').split('\n');
  const known = (k) => {
    const s = k.replace(/\s+/g, ' ').trim();
    if (/^(نام اصلی|original title)$/i.test(s)) return 'original';
    if (/^(نام فارسی|persian title)$/i.test(s)) return 'fa';
    if (/^(نام دیگر|also known as|aka)$/i.test(s)) return 'aka';
    if (/^(ژانر|ژانرها|genre|genres)$/i.test(s)) return 'genres';
    if (/^(مدت زمان|مدت|duration|runtime)$/i.test(s)) return 'duration';
    if (/^(زیرنویس|subtitle|subtitles)$/i.test(s)) return 'sub';
    if (/^(کشور|کشورها|country|countries)$/i.test(s)) return 'country';
    if (/^(سال|year)$/i.test(s)) return 'year';
    if (/^(رده سنی|age|mpa)$/i.test(s)) return 'age';
    if (/^(خلاصه داستان|خلاصه|plot|story|synopsis)$/i.test(s)) return 'plot';
    if (/^(کارگردان|director|directors)$/i.test(s)) return 'director';
    if (/^(بازیگران|cast|actors)$/i.test(s)) return 'cast';
    if (/^(اقتباس از|برگرفته از|based on)$/i.test(s)) return 'based';
    if (/^(زبان|languages?)$/i.test(s)) return 'language';
    return null;
  };

  let key = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([^:：]{2,30})[:：]\s*(.*)$/.exec(line);
    if (m) {
      const k = known(m[1]);
      if (k) {
        key = k;
        if (k === 'genres' || k === 'cast') out[k].push(...faList(m[2]));
        else if (!out[k]) out[k] = m[2].trim();
        continue;
      }
    }
    if (key === 'plot') out.plot += (out.plot ? ' ' : '') + line;
  }
  return out;
}

function normLink(l) {
  const quality = cleanTitle(l.quality);
  const url = String(l.url || '');
  if (url) rememberHost(url);

  const resMatch = quality.match(/(\d{3,4})/);
  const sizeMatch = quality.match(/\(([^)]*)\)/);
  const type = String(l.type || '').toLowerCase() ||
    (url.match(/\.(mp4|mkv|avi|ts|m4v)(?:$|\?)/i) || [])[1] || '';

  const isHevc = /x265|h\.?265|hevc|10\s*bit/i.test(url) || /x265|hevc|10\s*bit/i.test(quality);
  const isH264 = /x264|h\.?264|avc/i.test(url) || /x264|h264|avc/i.test(quality);

  return {
    id: l.id,
    quality,
    url,
    type,
    res: resMatch ? Number(resMatch[1]) : 0,
    size: sizeMatch ? sizeMatch[1].trim() : '',
    hevc: isHevc ? true : (isH264 ? false : null),
    dubbed: /دوبله|dubbed|\bdub\b/i.test(quality),
    trailer: /تیزر|تریلر|trailer|teaser/i.test(quality) || /\/Videos\//i.test(url),
  };
}

function normSeasons(data) {
  return ((data && data.seasons) || []).map((s, i) => ({
    id: s.id,
    title: cleanTitle(s.title) || ('فصل ' + (i + 1)),
    episodes: (s.episodes || []).map((e, j) => ({
      id: e.id,
      title: cleanTitle(e.title) || ('قسمت ' + (j + 1)),
      duration: e.duration || '',
      links: (e.links || []).map(normLink).filter((l) => l.url),
    })),
  }));
}

/* ---------------- API ---------------- */

const api = {
  home() {
    return cached('home', TTL.home, async () => {
      const [data, banners] = await Promise.all([
        apiFetch('home'),
        cached('banners', TTL.banners, () => apiFetch('banners')).catch(() => []),
      ]);
      const slides = (data && data.slides) || {};
      return {
        sections: (slides.movies || []).map((g, i) => ({
          key: 'nm' + i,
          title: cleanTitle(g.name) || ('بخش ' + (i + 1)),
          id: g.id,
          type: g.type,
          items: (g.items || []).map(card),
        })),
        banners: (banners || []).map((b) => ({
          title: cleanTitle(b.title),
          image: b.image_url || '',
          link: b.link || '',
        })),
        genres: (slides.genres || []).map((g) => ({ id: g.id, title: cleanTitle(g.title) })),
        countries: (slides.countries || []).map((c) => ({
          id: c.id, title: cleanTitle(c.title), image: c.image || '',
        })),
        stars: (slides.stars || []).map((s) => ({ id: s.id, name: cleanTitle(s.name), image: s.image || '' })),
        ads: data.ads || 'no',
        downloads: data.downloads || 'no',
        buy: data.buy_sub_url || '',
      };
    });
  },

  search(params) {
    const q = String(params.q || '').slice(0, 120);
    const type = params.type === 'movie' || params.type === 'series' ? params.type : '';
    const page = Math.min(Math.max(parseInt(params.page, 10) || 1, 1), 500);
    const genre = parseInt(params.genre, 10) || 0;
    const country = parseInt(params.country, 10) || 0;
    const dubbed = params.dubbed ? 1 : 0;
    const sub = params.sub ? 1 : 0;

    const key = ['s', q, type, page, genre, country, dubbed, sub].join('|');
    return cached(key, TTL.search, async () => {
      const body = {
        title: q,
        type: type || null,
        country_ids: country ? [country] : [],
        genre_ids: genre ? [genre] : [],
        start_year: null,
        end_year: null,
        imdb_rating_start: null,
        imdb_rating_end: null,
        is_dubbed: dubbed ? true : null,
        sub_status: sub ? 'fa' : null,
        sort_key: 'created_at',
        sort_order: 'desc',
      };
      const data = await apiFetch('v3/search?page=' + page, { method: 'POST', body });
      const pg = (data && data.paginate) || {};
      return {
        page,
        items: ((data && data.items) || []).map(card),
        has_more: !!pg.has_more,
        next_page: pg.next_page || (pg.has_more ? page + 1 : null),
      };
    });
  },

  detail(id) {
    return cached('detail|' + id, TTL.detail, async () => {
      const d = await apiFetch('movie/' + encodeURIComponent(id) + '/details');
      const info = parseDescription(d.description);
      rememberHost(d.poster);
      return {
        id: d.id,
        type: d.type === 'series' ? 'series' : 'movie',
        title: cleanTitle(d.title),
        year: Number(d.year) || 0,
        imdb: d.imdb_rating || '',
        poster: d.poster || '',
        dubbed: !!d.is_dubbed,
        sub: d.sub_status || '',
        duration: d.duration || info.duration || '',
        age: d.mpa || info.age || '',
        countries: (d.countries || []).map((x) => cleanTitle(x.title)).filter(Boolean),
        genres: (d.genres || []).map((x) => cleanTitle(x.title)).filter(Boolean),
        original: info.original || '',
        fa_title: info.fa || '',
        aka: info.aka || '',
        plot: info.plot || '',
        director: info.director || '',
        cast: (info.cast || []).join('، '),
        based: info.based || '',
        description: d.description || '',
      };
    });
  },

  links(id) {
    return cached('links|' + id, TTL.links, async () => {
      const d = await apiFetch('movie/' + encodeURIComponent(id) + '/links');
      rememberHost(d);
      return ((d && d.movie_links) || []).map(normLink).filter((l) => l.url);
    });
  },

  seasons(id) {
    return cached('seasons|' + id, TTL.seasons, async () => {
      const d = await apiFetch('movie/' + encodeURIComponent(id) + '/seasons');
      rememberHost(d);
      return normSeasons(d);
    });
  },
};

/* ---------------- پروکسی رسانه ---------------- */

function openMedia(target, headers) {
  return new Promise((resolve, reject) => {
    let hops = 0;
    const go = (current) => {
      if (!mediaAllowed(current)) return reject(new Error('media host not allowed'));
      const u = new URL(current);
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request({
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        headers: Object.assign({}, headers, { Host: u.hostname }),
        // زنجیرهٔ TLS سرور رسانه ناقص است؛ فقط برای همین میزبان‌های مجاز.
        rejectUnauthorized: false,
      }, (res) => {
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && loc) {
          res.resume();
          if (++hops > 5) return reject(new Error('too many redirects'));
          let next;
          try { next = new URL(loc, current).toString(); } catch (e) { return reject(e); }
          return go(next);
        }
        resolve({ res, url: current });
      });
      req.on('error', reject);
      req.setTimeout(20000, () => { try { req.destroy(new Error('timeout')); } catch (e) {} });
      req.end();
    };
    go(target);
  });
}

function mimeFor(url) {
  const m = /\.([a-z0-9]{2,5})(?:$|\?)/i.exec(url || '');
  const ext = m ? m[1].toLowerCase() : '';
  return {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    ts: 'video/mp2t',
    avi: 'video/x-msvideo',
    srt: 'text/plain; charset=utf-8',
    vtt: 'text/vtt; charset=utf-8',
  }[ext] || 'application/octet-stream';
}

function safeName(raw, finalUrl) {
  let name = String(raw || '').trim();
  if (!name) {
    try { name = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || ''); } catch (e) {}
  }
  name = name.replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length > 160) {
    const ext = (/\.[a-z0-9]{2,5}$/i.exec(name) || [''])[0];
    name = name.slice(0, 150 - ext.length) + ext;
  }
  if (!name) name = 'nextmovie';
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
    const ext = (new URL(finalUrl).pathname.match(/\.([a-z0-9]{2,5})$/i) || [])[1] || 'mkv';
    name += '.' + ext;
  }
  return name;
}

function asciiName(name) {
  const s = name.replace(/[^\x20-\x7e]+/g, '').replace(/["\\]/g, '').trim();
  return s && /\.[a-z0-9]{2,5}$/i.test(s) ? s : 'nextmovie.mkv';
}

async function mediaProxy(req, res, url, download) {
  const target = url.searchParams.get('u') || '';
  if (!mediaAllowed(target)) {
    json(res, 400, { error: 'آدرس رسانه مجاز نیست' });
    return;
  }

  const headers = {
    'User-Agent': MEDIA_UA,
    Accept: '*/*',
    'Accept-Language': 'fa-IR,fa;q=0.9,en;q=0.6',
    Referer: 'https://mihan-cdn.com/',
  };
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await openMedia(target, headers);
  } catch (e) {
    json(res, 502, { error: 'دریافت رسانه از سرور اصلی ناموفق بود' });
    return;
  }

  const up = upstream.res;
  const status = up.statusCode || 502;
  if (status !== 200 && status !== 206) {
    up.resume();
    json(res, 502, { error: 'سرور رسانه پاسخ ' + status + ' داد' });
    return;
  }

  const guessed = mimeFor(upstream.url);
  const upType = String(up.headers['content-type'] || '').toLowerCase();
  const streamType = !upType || upType.startsWith('application/octet-stream') || upType.startsWith('text/html')
    ? (guessed !== 'application/octet-stream' ? guessed : (upType || guessed))
    : upType;
  const out = {
    'Content-Type': download ? 'application/octet-stream' : streamType,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': download ? 'no-store' : 'public, max-age=3600',
  };
  if (up.headers['content-length']) out['Content-Length'] = up.headers['content-length'];
  if (up.headers['content-range']) out['Content-Range'] = up.headers['content-range'];

  if (download) {
    const name = safeName(url.searchParams.get('name'), upstream.url);
    out['Content-Disposition'] = 'attachment; filename="' + asciiName(name) +
      '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
    out['X-Content-Type-Options'] = 'nosniff';
  }

  res.writeHead(status === 206 ? 206 : 200, out);

  if (!up.pipe) { res.end(); return; }
  up.on('error', () => { try { res.destroy(); } catch (e) {} });
  res.on('close', () => { try { up.destroy(); } catch (e) {} });
  up.pipe(res);
}

/* ---------------- HTTP ---------------- */

function json(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(payload));
}

async function handle(req, res, url) {
  const p = url.pathname;
  try {
    if (p === '/api/nm/ping') {
      json(res, 200, { ok: true, base: NM_BASE });
      return;
    }
    if (p === '/api/nm/home') {
      json(res, 200, await api.home());
      return;
    }
    if (p === '/api/nm/search' || p === '/api/nm/browse') {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length > 120) {
        json(res, 400, { error: 'متن جستجو خیلی بلند است' });
        return;
      }
      json(res, 200, await api.search({
        q,
        type: url.searchParams.get('type') || '',
        genre: url.searchParams.get('genre') || '',
        country: url.searchParams.get('country') || '',
        dubbed: url.searchParams.get('dubbed') === '1',
        sub: url.searchParams.get('sub') === '1',
        page: url.searchParams.get('page') || 1,
      }));
      return;
    }

    let m;
    if ((m = /^\/api\/nm\/movie\/(\d+)\/links$/.exec(p))) {
      json(res, 200, { items: await api.links(m[1]) });
      return;
    }
    if ((m = /^\/api\/nm\/movie\/(\d+)\/seasons$/.exec(p))) {
      json(res, 200, { seasons: await api.seasons(m[1]) });
      return;
    }
    if ((m = /^\/api\/nm\/movie\/(\d+)$/.exec(p))) {
      json(res, 200, await api.detail(m[1]));
      return;
    }
    if (p === '/api/nm/stream' || p === '/api/nm/download') {
      await mediaProxy(req, res, url, p === '/api/nm/download');
      return;
    }

    json(res, 404, { error: 'مسیر نکست‌مووی یافت نشد' });
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch (x) {} return; }
    json(res, e instanceof ApiError ? e.status : 502, { error: e.message || 'خطای ناشناخته' });
  }
}

module.exports = { handle, api, mediaAllowed, NM_BASE, APP_UA };
