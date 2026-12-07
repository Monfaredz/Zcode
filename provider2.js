'use strict';

/**
 * ناین مووی — کاتالوگ نهم (9movie.info)
 * کاتالوگ از WordPress REST خوانده می‌شود. پخش/دانلود فقط با نشست حساب
 * خودِ کاربر (اشتراک فعال) کار می‌کند: ورود از طریق همان اکشن‌های سایت
 * (`/n-ajax` → login_user_pass، ninemovie_load_online_modal) انجام می‌شود و
 * رمز عبور فقط برای همان درخواست ورود استفاده و ذخیره نمی‌شود؛ تنها کوکی
 * نشست روی همین رایانه می‌ماند.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const NMV_BASE = process.env.NINEMOVIE_BASE || 'https://9movie.info';
const NMV_API = NMV_BASE + '/wp-json/wp/v2';
const AJAX = NMV_BASE + '/n-ajax';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

/* IMDb شناسهٔ هر عنوان فقط در صفحهٔ خودش هست؛ همان endpoint عمومی که
   خود IMDb در صفحه‌اش صدا می‌زند را می‌خوانیم و اگر جواب نداد مهم نیست. */
const IMDB_RATINGS = (id) =>
  'https://p.media-imdb.com/static-content/documents/v1/title/' + id +
  '/ratings%3Fjsonp=imdb.rating.run:imdb.api.title.ratings/data.json?u=ur54037642&s=p4';

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status || 502;
  }
}

/* ---------------- HTTP ---------------- */

async function fetchRes(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), (opts && opts.timeoutMs) || 15000);
  try {
    return await fetch(url, {
      headers: Object.assign(
        { Accept: 'application/json', 'User-Agent': UA, 'Accept-Language': 'fa-IR,fa;q=0.9,en;q=0.6' },
        (opts && opts.headers) || {}
      ),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function wpJson(pathname, params) {
  const qs = params
    ? Object.keys(params)
        .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
        .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
        .join('&')
    : '';
  const url = NMV_API + pathname + (qs ? '?' + qs : '');
  let res;
  try {
    res = await fetchRes(url);
  } catch (e) {
    throw new ApiError('ارتباط با ناین مووی برقرار نشد');
  }
  if (!res.ok) {
    try { await res.text(); } catch (e) {}
    if (res.status === 404) throw new ApiError('این عنوان در ناین مووی پیدا نشد', 404);
    throw new ApiError(
      res.status === 400 ? 'درخواست کاتالوگ ناین مووی نامعتبر بود' : 'کاتالوگ ناین مووی پاسخ ' + res.status + ' داد',
      res.status === 400 ? 400 : 502
    );
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new ApiError('پاسخ کاتالوگ ناین مووی معتبر نبود');
  }
  return { json, headers: res.headers };
}

async function fetchText(url, timeoutMs) {
  try {
    const res = await fetchRes(url, { headers: { Accept: 'text/html,*/*' }, timeoutMs: timeoutMs || 20000 });
    if (!res.ok) { try { await res.text(); } catch (e) {} return ''; }
    return await res.text();
  } catch (e) {
    return '';
  }
}

/* ---------------- کش ---------------- */

const cache = new Map();
const TTL = {
  home: 5 * 60e3,
  list: 2 * 60e3,
  search: 60e3,
  detail: 10 * 60e3,
  terms: 12 * 3600e3,
  media: 12 * 3600e3,
  imdb: 24 * 3600e3,
};

function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.v);
  return fn().then((v) => {
    if (cache.size > 300) cache.clear();
    cache.set(key, { t: Date.now(), v });
    return v;
  });
}

/* ---------------- واژه‌نامه ---------------- */

const TAX = {
  genre: 'genre',
  type: 'movie-type',
  year: 'year-movie',
  imdb: 'imdb-rating-range',
  quality: 'v-quality',
  tag: 'movie-tag',
  language: 'language-movie',
  country: 'country-movie',
  age: 'age-rank',
};

function entities(s) {
  return String(s == null ? '' : s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function termMap(kind) {
  return cached('tax|' + kind, TTL.terms, async () => {
    const map = new Map();
    const counts = new Map();
    let page = 1;
    let pages = 1;
    do {
      const { json, headers } = await wpJson('/' + TAX[kind], {
        per_page: 100,
        page,
        _fields: 'id,name,count',
      });
      if (!Array.isArray(json)) break;
      for (const t of json) {
        map.set(t.id, entities(t.name));
        counts.set(t.id, Number(t.count) || 0);
      }
      pages = Math.min(parseInt(headers.get('x-wp-totalpages') || '1', 10) || 1, 6);
      page++;
    } while (page <= pages);
    return { map, counts };
  });
}

/* ---------------- نرمال‌سازی ---------------- */

const QUALITY_ORDER = ['4k', '1080p', '720p', '480p'];

function typeOf(names) {
  if (names.includes('سریال')) return 'series';
  if (names.includes('انیمه')) return 'anime';
  return 'movie';
}

function imdbLabel(names) {
  const hit = (names || []).find(Boolean);
  if (!hit) return '';
  const m = /بالای\s*(\d+(?:\.\d+)?)/.exec(hit);
  if (m) return m[1] + '+';
  const z = /زیر\s*(\d+(?:\.\d+)?)/.exec(hit);
  if (z) return '<' + z[1];
  return hit;
}

function posterMap(ids) {
  const uniq = [...new Set((ids || []).filter((x) => Number.isFinite(x) && x > 0))];
  if (!uniq.length) return Promise.resolve(new Map());
  const key = 'media|' + uniq.join(',');
  return cached(key, TTL.media, async () => {
    const out = new Map();
    for (let i = 0; i < uniq.length; i += 100) {
      const { json } = await wpJson('/media', {
        include: uniq.slice(i, i + 100).join(','),
        per_page: 100,
        _fields: 'id,source_url',
      });
      if (Array.isArray(json)) {
        for (const m of json) if (m.id && m.source_url) out.set(m.id, m.source_url);
      }
    }
    return out;
  });
}

async function normalizeItems(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const [typeTax, yearTax, imdbTax, qualityTax, tagTax, genresTax] = await Promise.all(
    ['type', 'year', 'imdb', 'quality', 'tag', 'genre'].map((k) => termMap(k).catch(() => ({ map: new Map() })))
  );
  let posters = new Map();
  try { posters = await posterMap(raw.map((r) => r.featured_media)); } catch (e) {}

  const pick = (tax, ids) => (ids || []).map((id) => tax.map.get(id)).filter(Boolean);

  return raw.map((r) => {
    const tNames = pick(typeTax, r['movie-type']);
    const tags = pick(tagTax, r['movie-tag']);
    const qualities = pick(qualityTax, r['v-quality'])
      .sort((a, b) => QUALITY_ORDER.indexOf(a.toLowerCase()) - QUALITY_ORDER.indexOf(b.toLowerCase()));
    return {
      id: r.id,
      title: entities(r.title && r.title.rendered),
      slug: r.slug || '',
      site: r.link || (NMV_BASE + '/movie/' + (r.slug || '')),
      poster: posters.get(r.featured_media) || '',
      year: (pick(yearTax, r['year-movie'])[0] || '').slice(0, 4),
      type: typeOf(tNames),
      genres: pick(genresTax, r.genre).slice(0, 3),
      imdb: imdbLabel(pick(imdbTax, r['imdb-rating-range'])),
      quality: qualities,
      dubbed: tags.some((t) => /دوبله/.test(t)),
      sub: tags.some((t) => /زیرنویس/.test(t)),
      locked: true,
    };
  });
}

/* ---------------- API ---------------- */

async function list(params) {
  params = params || {};
  const page = Math.min(Math.max(parseInt(params.page, 10) || 1, 1), 880);
  const q = String(params.q || '').trim().slice(0, 120);
  const genre = parseInt(params.genre, 10) || 0;

  const key = ['l', page, q, genre, params.type || ''].join('|');
  return cached(key, q ? TTL.search : TTL.list, async () => {
    const query = { per_page: 24, page, orderby: 'date', order: 'desc' };
    if (q) query.search = q;
    if (genre) query.genre = genre;

    const typeWanted = params.type;
    if (typeWanted === 'movie' || typeWanted === 'series' || typeWanted === 'anime') {
      const t = await termMap('type').catch(() => null);
      const name = typeWanted === 'movie' ? 'فیلم' : typeWanted === 'series' ? 'سریال' : 'انیمه';
      const hit = t && [...t.map.entries()].find(([, n]) => n === name);
      if (hit) query['movie-type'] = hit[0];
    } else if (typeWanted === 'dubbed') {
      const t = await termMap('tag').catch(() => null);
      const ids = t
        ? [...t.map.entries()].filter(([, n]) => /^فیلم دوبله فارسی$|^سریال دوبله فارسی$/.test(n)).map(([id]) => id)
        : [];
      if (ids.length) query['movie-tag'] = ids.join(',');
    }

    const { json, headers } = await wpJson('/movies', query);
    const items = await normalizeItems(json);
    const totalPages = parseInt(headers.get('x-wp-totalpages') || '1', 10) || 1;
    return { page, items, has_more: page < totalPages, total_pages: totalPages };
  });
}

function home() {
  return cached('home', TTL.home, async () => {
    const [latest, films, series, anime, genreTax] = await Promise.all([
      list({ page: 1 }),
      list({ page: 1, type: 'movie' }),
      list({ page: 1, type: 'series' }),
      list({ page: 1, type: 'anime' }),
      termMap('genre').catch(() => ({ map: new Map(), counts: new Map() })),
    ]);
    const sections = [
      { key: 'new', title: 'تازه‌ترین‌ها', items: latest.items },
      { key: 'films', title: 'فیلم‌های تازه', items: films.items },
      { key: 'series', title: 'سریال‌های تازه', items: series.items },
      { key: 'anime', title: 'انیمه', items: anime.items },
    ].filter((s) => s.items.length);

    const genres = [...genreTax.map.entries()]
      .map(([id, name]) => ({ id, name, count: genreTax.counts.get(id) || 0 }))
      .filter((g) => g.count > 50)
      .sort((a, b) => b.count - a.count)
      .slice(0, 14)
      .map((g) => ({ id: g.id, title: g.name }));

    if (!sections.length) throw new ApiError('کاتالوگ ناین مووی خالی است');
    return { sections, genres };
  });
}

function pageInfo(html) {
  const out = {};
  if (!html) return out;
  const plot = /class="[^"]*about-movie[^"]*"[^>]*>\s*<p>([\s\S]*?)<\/p>/i.exec(html);
  if (plot) out.plot = entities(plot[1].replace(/<[^>]+>/g, ' '));
  const imdb = /"propertyID":"IMDb","value":"(tt\d+)"/.exec(html) || /imdb\.com\/title\/(tt\d+)/.exec(html);
  if (imdb) out.imdbId = imdb[1];
  const og = /<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i.exec(html);
  if (og && !out.plot) out.plot = entities(og[1]);
  return out;
}

async function imdbRating(imdbId) {
  if (!imdbId) return null;
  return cached('imdb|' + imdbId, TTL.imdb, async () => {
    let res;
    try { res = await fetchRes(IMDB_RATINGS(imdbId), { timeoutMs: 12000 }); } catch (e) { return null; }
    if (!res.ok) { try { await res.text(); } catch (e) {} return null; }
    let txt = '';
    try { txt = await res.text(); } catch (e) { return null; }
    const a = txt.indexOf('(');
    const b = txt.lastIndexOf(')');
    if (a < 0 || b <= a) return null;
    try {
      const j = JSON.parse(txt.slice(a + 1, b));
      const r = j && j.resource;
      if (!r || !r.rating) return null;
      return { rating: String(r.rating), votes: Number(r.ratingCount) || 0 };
    } catch (e) {
      return null;
    }
  });
}

async function detail(id) {
  const key = 'd|' + id;
  return cached(key, TTL.detail, async () => {
    const { json: raw } = await wpJson('/movies/' + encodeURIComponent(id), { _embed: 1 });
    if (!raw || !raw.id) throw new ApiError('این عنوان در ناین مووی پیدا نشد', 404);

    const embedded = raw._embedded || {};
    const terms = (embedded['wp:term'] || []).flat();
    const tax = (kind) => terms.filter((t) => t.taxonomy === kind).map((t) => entities(t.name));
    const media = (embedded['wp:featuredmedia'] || [])[0] || {};

    const info = pageInfo(await fetchText(raw.link || NMV_BASE));
    const imdb = await imdbRating(info.imdbId);

    const types = tax('movie-type');
    return {
      id: raw.id,
      title: entities(raw.title && raw.title.rendered),
      slug: raw.slug || '',
      site: raw.link || '',
      poster: media.source_url || '',
      year: (tax('year-movie')[0] || '').slice(0, 4),
      type: typeOf(types),
      genres: tax('genre'),
      countries: tax('country-movie'),
      languages: tax('language-movie'),
      tags: tax('movie-tag'),
      quality: tax('v-quality').sort(
        (a, b) => QUALITY_ORDER.indexOf(a.toLowerCase()) - QUALITY_ORDER.indexOf(b.toLowerCase())
      ),
      age: tax('age-rank')[0] || '',
      imdbRange: imdbLabel(tax('imdb-rating-range')),
      imdb: imdb ? imdb.rating : '',
      imdbVotes: imdb ? imdb.votes : 0,
      imdbId: info.imdbId || '',
      plot: info.plot || '',
      locked: true,
      note: 'پخش و دانلود در ناین مووی نیازمند حساب کاربری با اشتراک فعال است.',
    };
  });
}

/* ---------------- نشست کاربر (حساب خودِ کاربر) ----------------
   ورود با همان مسیر خود سایت انجام می‌شود:
     GET  /login           → کوكی PHPSESSID + auth_nonce + فیلد token
     POST /n-ajax          → action=login_user_pass
   فقط کوکی نشست روی دیسک می‌ماند (mode 600)؛ رمز عبور جایی ذخیره نمی‌شود. */

const STATE_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZCodeUI');
const SESSION_FILE = path.join(STATE_DIR, 'nine-session.json');

let SESSION = loadSession();

function loadSession() {
  try {
    const j = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    return { cookies: j.cookies && typeof j.cookies === 'object' ? j.cookies : {}, at: j.at || 0 };
  } catch (e) {
    return { cookies: {}, at: 0 };
  }
}

function saveSession() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(SESSION), { mode: 0o600 });
  } catch (e) {}
}

function cookieHeader() {
  return Object.keys(SESSION.cookies).map((k) => k + '=' + SESSION.cookies[k]).join('; ');
}

function absorbCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const pair = String(line).split(';')[0];
    const i = pair.indexOf('=');
    if (i < 1) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (!name) continue;
    if (/^(PHPSESSID|wordpress_logged_in_|wordpress_sec_|wp-)/i.test(name)) SESSION.cookies[name] = value;
  }
}

async function siteFetch(pathname, opts) {
  opts = opts || {};
  const headers = Object.assign(
    {
      'User-Agent': UA,
      'Accept-Language': 'fa-IR,fa;q=0.9,en;q=0.6',
      Referer: NMV_BASE + '/',
    },
    opts.headers || {}
  );
  if (Object.keys(SESSION.cookies).length) headers.Cookie = cookieHeader();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(NMV_BASE + pathname, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      redirect: 'follow',
      signal: ctrl.signal,
    });
    absorbCookies(res);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function nDataOf(html) {
  const m = /nData\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html || '');
  if (!m) return {};
  try { return JSON.parse(m[1]); } catch (e) { return {}; }
}

function looksLoggedIn(html) {
  if (!html) return false;
  return /(?:href|action)="[^"]*(?:logout|panel\/?logout)|class="[^"]*\buser_(?:profile|panel)\b/.test(html);
}

async function sessionStatus() {
  const out = { loggedIn: false, at: SESSION.at || 0 };
  if (!Object.keys(SESSION.cookies).length) return out;
  try {
    const res = await siteFetch('/panel');
    const html = await res.text();
    out.loggedIn = looksLoggedIn(html) && !/\/login\?redirect/i.test(res.url || '');
  } catch (e) {
    out.loggedIn = false;
  }
  return out;
}

async function login(username, password) {
  if (!username || !password) throw new ApiError('نام کاربری و رمز عبور لازم است', 400);

  SESSION = { cookies: {}, at: 0 };
  const page = await siteFetch('/login');
  const html = await page.text();
  const nd = nDataOf(html);
  const tok = /id="token"[^>]*value="([^"]*)"/.exec(html);
  const body = new URLSearchParams({
    action: 'login_user_pass',
    redirect_to: '/panel',
    username: String(username),
    password: String(password),
    token: tok ? tok[1] : '',
    security: nd.auth_nonce || '',
  });

  const res = await siteFetch('/n-ajax', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json, text/javascript, */*; q=0.01',
    },
  });
  let j = null;
  try { j = await res.json(); } catch (e) {}
  if (!j || (j.status !== 'success' && !j.redirect)) {
    SESSION = { cookies: {}, at: 0 };
    saveSession();
    throw new ApiError((j && j.msg) || 'ورود به ناین مووی انجام نشد', 401);
  }

  SESSION.at = Date.now();
  saveSession();
  const st = await sessionStatus();
  if (!st.loggedIn) throw new ApiError('ورود انجام شد ولی نشست تأیید نشد؛ دوباره تلاش کنید', 502);
  return st;
}

function logout() {
  SESSION = { cookies: {}, at: 0 };
  saveSession();
  return { loggedIn: false };
}

/* ---------------- استخراج لینک پخش/دانلود ---------------- */

const attrOf = (tag, name) => {
  const m = new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i').exec(tag) || new RegExp(name + "\\s*=\\s*'([^']*)'", 'i').exec(tag);
  return m ? m[1] : '';
};

const MEDIA_RE = /\.(mp4|m3u8|mkv|webm|avi|ts|mpd)(\?|#|$)/i;
const DL_RE = /\.(mp4|mkv|avi|ts|zip|rar)(\?|#|$)/i;

function qualityOf(text) {
  const m = /(2160p|1440p|1080p|720p|480p|360p|4k)/i.exec(text || '');
  return m ? m[1].toLowerCase() : '';
}
function sizeOf(text) {
  const m = /(\d+(?:\.\d+)?)\s*(GB|MB|گیگ|مگ)/i.exec(text || '');
  return m ? m[1] + ' ' + m[2] : '';
}

function extractLinks(html) {
  const items = [];
  const seen = new Set();
  const push = (url, meta) => {
    if (!url || seen.has(url)) return;
    if (!/^https?:\/\//i.test(url) && !url.startsWith('/')) return;
    const abs = url.startsWith('/') ? NMV_BASE + url : url;
    if (!/^https?:\/\//i.test(abs)) return;
    seen.add(url);
    rememberHost(abs);
    const label = entities(meta.label || '');
    items.push({
      url: abs,
      label: label || (meta.kind === 'video' ? 'لینک پخش' : 'لینک'),
      quality: qualityOf(label) || qualityOf(abs),
      size: sizeOf(label),
      kind: meta.kind,
      download: !!meta.download,
    });
  };

  for (const m of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const tag = m[0].slice(0, m[0].indexOf('>') + 1);
    if (/\bnot_free\b/.test(tag)) continue;
    const href = attrOf(tag, 'href');
    if (!href || /^(#|javascript:|mailto:)/i.test(href)) continue;
    const text = entities(m[1].replace(/<[^>]+>/g, ' ')).trim();
    const isMedia = MEDIA_RE.test(href) || MEDIA_RE.test(text);
    push(href, {
      label: text,
      kind: isMedia ? 'video' : 'embed',
      download: DL_RE.test(href) || /دانلود|download/i.test(text) || /\/dl\//i.test(href),
    });
  }

  for (const m of html.matchAll(/<(?:iframe|video|source|embed)\b[^>]*>/gi)) {
    const tag = m[0];
    const url = attrOf(tag, 'src') || attrOf(tag, 'data-src');
    if (!url) continue;
    push(url, { label: attrOf(tag, 'title') || '', kind: 'video' });
  }

  for (const m of html.matchAll(/<[^>]*\bdata-(?:link|links|url|src|file|video|href)\s*=\s*"([^"]+)"/gi)) {
    if (/\bnot_free\b/.test(m[0])) continue;
    if (!/^https?:\/\//i.test(m[1]) && !m[1].startsWith('/')) continue;
    push(m[1], { label: '', kind: MEDIA_RE.test(m[1]) ? 'video' : 'embed' });
  }

  return items;
}

function seasonKeys(html) {
  const keys = [];
  for (const m of html.matchAll(/class="[^"]*each_online_modal_tab[^"]*"[^>]*data-key="([^"]+)"/gi)) {
    if (!keys.includes(m[1])) keys.push(m[1]);
  }
  for (const m of html.matchAll(/class="[^"]*online_link_option[^"]*"[^>]*data-key="([^"]+)"/gi)) {
    if (!keys.includes(m[1])) keys.push(m[1]);
  }
  return keys;
}

async function ajaxAction(action, fields) {
  const body = new URLSearchParams(Object.assign({ action }, fields));
  const res = await siteFetch('/n-ajax', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json, text/javascript, */*; q=0.01',
    },
  });
  let j = null;
  try { j = await res.json(); } catch (e) {}
  if (!j) throw new ApiError('پاسخ ناین مووی برای پخش معتبر نبود');
  return j;
}

/** لینک‌های پخش/دانلود یک عنوان — فقط با نشست معتبر. */
async function play(id) {
  const st = await sessionStatus();
  if (!st.loggedIn) throw new ApiError('برای پخش باید با حساب ناین مووی وارد شوید', 401);

  // /movies/<id> به آرشیو ریدایرکت می‌شود؛ مسیر واقعی صفحه از فیلد link می‌آید
  const { json: raw } = await wpJson('/movies/' + encodeURIComponent(id), { _fields: 'id,link' });
  if (!raw || !raw.link) throw new ApiError('این عنوان در ناین مووی پیدا نشد', 404);
  const canonical = new URL(raw.link);

  const res = await siteFetch(canonical.pathname + canonical.search);
  const page = await res.text();
  const tag = /<[^>]*class="[^"]*online_links_modal[^"]*"[^>]*>/i.exec(page);
  if (!tag) {
    throw new ApiError(
      'این عنوان پخش آنلاین ندارد؛ ممکن است اشتراک شما آن را پوشش ندهد یا لینک‌ها هنوز منتشر نشده باشند',
      404
    );
  }
  const security = attrOf(tag[0], 'data-security');
  const postId = attrOf(tag[0], 'data-post-id') || String(id);
  if (!security) throw new ApiError('نشست شما برای دریافت لینک کافی نیست؛ دوباره وارد شوید', 401);

  const first = await ajaxAction('ninemovie_load_online_modal', { post_id: postId, security });
  if (!first || !first.success || !first.data || !first.data.html) {
    throw new ApiError((first && first.data && first.data.message) || 'ناین مووی لینکی برنگرداند', 502);
  }

  let html = first.data.html;
  // فصل اول همراه پاسخ باز می‌آید؛ بقیه باید جداگانه گرفته شوند
  const inlined = new Set();
  for (const m of html.matchAll(/class="[^"]*each_online_modal_tab[^"]*"[^>]*>/gi)) {
    const k = attrOf(m[0], 'data-key');
    if (k) inlined.add(k);
  }
  for (const key of seasonKeys(html).filter((k) => !inlined.has(k)).slice(0, 12)) {
    try {
      const s = await ajaxAction('ninemovie_load_online_season', { post_id: postId, season_key: key, security });
      if (s && s.success && s.data && s.data.html) html += s.data.html;
    } catch (e) {}
  }

  const items = extractLinks(html);
  const videos = items.filter((i) => i.kind === 'video');
  const downloads = items.filter((i) => i.download && i.kind !== 'video');
  if (!items.length) {
    throw new ApiError('لینکی در پاسخ ناین مووی پیدا نشد؛ احتمالاً اشتراک این عنوان را پوشش نمی‌دهد', 404);
  }
  return { id: Number(id), items: videos.concat(downloads), all: items.length };
}

/* ---------------- پروکسی رسانه (با کوکی نشست) ---------------- */

const dynHosts = new Map();
function rememberHost(value) {
  if (!value) return;
  try {
    const u = new URL(value);
    if (!/^https?:$/.test(u.protocol)) return;
    dynHosts.set(u.hostname.toLowerCase(), Date.now() + 12 * 3600e3);
    if (dynHosts.size > 300) {
      const now = Date.now();
      for (const [h, exp] of dynHosts) if (exp <= now) dynHosts.delete(h);
    }
  } catch (e) {}
}

function mediaAllowed(target) {
  try {
    const u = new URL(target);
    if (!/^https?:$/.test(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    const baseHost = new URL(NMV_BASE).hostname.toLowerCase();
    if (host === baseHost) return true;
    const exp = dynHosts.get(host);
    return !!(exp && exp > Date.now());
  } catch (e) {
    return false;
  }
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
    m3u8: 'application/vnd.apple.mpegurl',
    mpd: 'application/dash+xml',
    srt: 'text/plain; charset=utf-8',
    vtt: 'text/vtt; charset=utf-8',
  }[ext] || 'application/octet-stream';
}

function mimeOf(url, upstream) {
  const raw = String((upstream && upstream.headers.get('content-type')) || '').toLowerCase();
  if (raw && !raw.startsWith('application/octet-stream') && !raw.startsWith('text/html')) return raw;
  return mimeFor(url);
}

function safeName(raw, finalUrl) {
  let name = String(raw || '').trim();
  if (!name) {
    try { name = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || ''); } catch (e) {}
  }
  name = name.replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) name = 'nine';
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
    const ext = (new URL(finalUrl).pathname.match(/\.([a-z0-9]{2,5})$/i) || [])[1] || 'mp4';
    name += '.' + ext;
  }
  return name;
}

function asciiName(name) {
  const s = name.replace(/[^\x20-\x7e]+/g, '').replace(/["\\]/g, '').trim();
  return s && /\.[a-z0-9]{2,5}$/i.test(s) ? s : 'nine.mp4';
}

async function mediaProxy(req, res, url, download) {
  const target = url.searchParams.get('u') || '';
  if (!mediaAllowed(target)) {
    json(res, 400, { error: 'آدرس رسانه مجاز نیست' });
    return;
  }

  const headers = {
    'User-Agent': UA,
    Accept: '*/*',
    'Accept-Language': 'fa-IR,fa;q=0.9,en;q=0.6',
    Referer: NMV_BASE + '/',
  };
  if (Object.keys(SESSION.cookies).length) headers.Cookie = cookieHeader();
  if (req.headers.range) headers.Range = req.headers.range;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  let up;
  try {
    up = await fetch(target, { headers, redirect: 'follow', signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    json(res, 502, { error: 'دریافت رسانه از ناین مووی ناموفق بود' });
    return;
  }

  const status = up.status;
  if (status !== 200 && status !== 206) {
    clearTimeout(timer);
    try { await up.text(); } catch (e) {}
    json(res, 502, { error: 'سرور رسانه پاسخ ' + status + ' داد' });
    return;
  }

  const out = {
    'Content-Type': download ? 'application/octet-stream' : mimeOf(target, up),
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': download ? 'no-store' : 'public, max-age=3600',
  };
  const len = up.headers.get('content-length');
  const range = up.headers.get('content-range');
  if (len) out['Content-Length'] = len;
  if (range) out['Content-Range'] = range;

  if (download) {
    const name = safeName(url.searchParams.get('name'), target);
    out['Content-Disposition'] =
      'attachment; filename="' + asciiName(name) + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
    out['X-Content-Type-Options'] = 'nosniff';
  }

  res.writeHead(status === 206 ? 206 : 200, out);
  if (!up.body || !up.body.getReader) { clearTimeout(timer); res.end(); return; }

  const reader = up.body.getReader();
  const pump = () => reader.read().then(({ done, value }) => {
    if (done) { clearTimeout(timer); res.end(); return; }
    if (!res.write(Buffer.from(value))) {
      res.once('drain', pump);
      return undefined;
    }
    return pump();
  }).catch(() => { clearTimeout(timer); try { res.destroy(); } catch (e) {} });

  res.on('close', () => { clearTimeout(timer); try { reader.cancel(); } catch (e) {} });
  pump();
}

/* ---------------- HTTP handler ---------------- */

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); try { req.destroy(); } catch (e) {} return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** ورود فقط از حلقهٔ محلی یا شبکهٔ خصوصی — رمز عبور از اینترنت رد نمی‌شود. */
function privateClient(req) {
  const addr = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!addr) return false;
  if (addr === '::1' || addr === '127.0.0.1' || addr.startsWith('127.')) return true;
  if (/^10\./.test(addr) || /^192\.168\./.test(addr)) return true;
  const m = /^172\.(\d+)\./.exec(addr);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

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
    if (p === '/api/nine/ping') {
      json(res, 200, { ok: true, base: NMV_BASE, api: NMV_API, playback: 'subscription' });
      return;
    }
    if (p === '/api/nine/home') {
      json(res, 200, await home());
      return;
    }
    if (p === '/api/nine/list') {
      json(res, 200, await list({
        page: url.searchParams.get('page') || 1,
        q: url.searchParams.get('q') || '',
        genre: url.searchParams.get('genre') || '',
        type: url.searchParams.get('type') || '',
      }));
      return;
    }
    if (p === '/api/nine/session') {
      json(res, 200, await sessionStatus());
      return;
    }
    if (p === '/api/nine/login') {
      if (req.method !== 'POST') { json(res, 405, { error: 'فقط POST' }); return; }
      if (!privateClient(req)) { json(res, 403, { error: 'ورود فقط از شبکهٔ محلی مجاز است' }); return; }
      let body = {};
      try { body = JSON.parse(await readBody(req, 8 * 1024)) || {}; } catch (e) {
        json(res, 400, { error: 'بدنهٔ درخواست معتبر نیست' });
        return;
      }
      const st = await login(String(body.username || '').trim(), String(body.password || ''));
      json(res, 200, st);
      return;
    }
    if (p === '/api/nine/logout') {
      if (req.method !== 'POST') { json(res, 405, { error: 'فقط POST' }); return; }
      json(res, 200, logout());
      return;
    }
    if (p === '/api/nine/media' || p === '/api/nine/download') {
      await mediaProxy(req, res, url, p === '/api/nine/download');
      return;
    }
    let m = /^\/api\/nine\/play\/(\d+)$/.exec(p);
    if (m) {
      json(res, 200, await play(m[1]));
      return;
    }
    m = /^\/api\/nine\/post\/(\d+)$/.exec(p);
    if (m) {
      json(res, 200, await detail(m[1]));
      return;
    }
    json(res, 404, { error: 'مسیر ناین مووی یافت نشد' });
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch (x) {} return; }
    json(res, e instanceof ApiError ? e.status : 502, { error: e.message || 'خطای ناشناخته' });
  }
}

module.exports = { handle, NMV_BASE, NMV_API, UA, sessionStatus, privateClient };
