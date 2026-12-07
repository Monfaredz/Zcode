/**
 * TMDB — پیدا کردن نسخهٔ انگلیسی یک فیلم برای پس‌زمینه و امتیاز.
 *
 * این کد قبلاً داخل server.js بود. جدا شد تا نسخهٔ Netlify (که یک تابع
 * stateless است و ffmpeg یا دیسک ندارد) همان منطق را بدون کپی‌کردن مصرف کند.
 *
 * کلید: اول از env (روی Netlify فقط همین در دسترس است)، و اگر نبود از
 * %LOCALAPPDATA%\ZCodeUI\tmdb.json (همان‌جا که نسخهٔ محلی نگه می‌دارد).
 * اگر هیچ‌کدام نبود، find() برابر null برمی‌گرداند و رابط فقط اطلاعات
 * ضعیف‌تری نشان می‌دهد — هیچ چیز نمی‌شکند.
 */

const fs = require('fs');
const path = require('path');

const AUTH = (() => {
  let token = process.env.TMDB_READ_TOKEN || '';
  let apiKey = process.env.TMDB_API_KEY || '';
  if (!token && !apiKey) {
    try {
      const p = path.join(process.env.LOCALAPPDATA || '', 'ZCodeUI', 'tmdb.json');
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      token = j.readToken || '';
      apiKey = j.apiKey || '';
    } catch (e) {}
  }
  return { token, apiKey };
})();

const CACHE = new Map();
const MOVIE_CACHE = new Map();
const TTL = 24 * 3600 * 1000;

function norm(s) {
  return String(s || '').toLowerCase()
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .replace(/\s+\d{4}\s*$/, '')
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ')
    .trim();
}

function normName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ').trim();
}

function nameSame(a, b) {
  if (a === b) return true;
  const A = a.split(' ').filter(Boolean).sort().join(' ');
  const B = b.split(' ').filter(Boolean).sort().join(' ');
  return A === B;
}

function lev(a, b) {
  const A = norm(a), B = norm(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  let prev = Array.from({ length: B.length + 1 }, (_, i) => i);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[B.length] / Math.max(A.length, B.length);
}

function titleScore(a, b) {
  const A = norm(a), B = norm(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const x = new Set(A.split(' ').filter(Boolean));
  const y = new Set(B.split(' ').filter(Boolean));
  let n = 0;
  x.forEach(w => { if (y.has(w)) n++; });
  return Math.max(2 * n / (x.size + y.size), lev(a, b));
}

async function tmdbJson(pathname) {
  let q = 'https://api.themoviedb.org/3' + pathname;
  if (!AUTH.token) q += (q.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(AUTH.apiKey);
  const headers = { accept: 'application/json' };
  if (AUTH.token) headers.Authorization = 'Bearer ' + AUTH.token;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const r = await fetch(q, { headers, signal: controller.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function movie(id) {
  const hit = MOVIE_CACHE.get(id);
  if (hit && Date.now() - hit.t < TTL) return hit.a;
  const j = await tmdbJson('/movie/' + id + '?language=en-US&append_to_response=credits');
  const a = j && j.id ? j : null;
  if (MOVIE_CACHE.size > 240) MOVIE_CACHE.clear();
  MOVIE_CACHE.set(id, { t: Date.now(), a });
  return a;
}

function directors(j) {
  return ((j && j.credits && j.credits.crew) || [])
    .filter(x => x.job === 'Director').map(x => x.name || '').filter(Boolean);
}

function pick(list, title, year, director) {
  const wantYear = Number(year) || 0;
  const wantDirs = String(director || '').split(/[,،|&;/]+/).map(normName).filter(Boolean);
  const scored = [];
  for (const j of list) {
    if (!j || !j.id) continue;
    const ts = Math.max(0, ...[j.title, j.original_title].filter(Boolean).map(n => titleScore(n, title)));
    if (ts < 0.84) continue;
    const cy = Number(String(j.release_date || '').slice(0, 4)) || 0;
    if (wantYear && (!cy || Math.abs(wantYear - cy) > 1)) continue;
    const dirs = directors(j).map(normName);
    const dirHit = wantDirs.length ? wantDirs.some(w => dirs.some(d => nameSame(w, d))) : null;
    if (wantDirs.length && !dirHit) continue;
    scored.push({ j, ts, dy: wantYear && cy ? Math.abs(wantYear - cy) : 99, dirHit: dirHit ? 1 : 0 });
  }
  scored.sort((a, b) =>
    (b.dirHit - a.dirHit) || (a.dy - b.dy) || (b.ts - a.ts) ||
    ((b.j.popularity || 0) - (a.j.popularity || 0))
  );
  return scored[0] ? scored[0].j : null;
}

async function search(title, year, director) {
  const wantYear = Number(year) || 0;
  const years = wantYear ? [wantYear, wantYear - 1, wantYear + 1] : [0];
  const seen = new Set();
  for (const y of years) {
    let path = '/search/movie?language=en-US&include_adult=false&page=1&query=' + encodeURIComponent(title);
    if (y) path += '&year=' + y;
    const j = await tmdbJson(path);
    const list = [];
    for (const c of ((j && j.results) || [])) {
      if (!c || !c.id || seen.has(c.id)) continue;
      if (!c.backdrop_path && !c.poster_path) continue;
      const cy = Number(String(c.release_date || '').slice(0, 4)) || 0;
      if (wantYear && (!cy || Math.abs(wantYear - cy) > 1)) continue;
      const ts = Math.max(0, ...[c.title, c.original_title].filter(Boolean).map(n => titleScore(n, title)));
      if (ts < 0.84) continue;
      seen.add(c.id);
      list.push(c);
    }
    if (!list.length) continue;
    const pool = director
      ? (await Promise.all(list.slice(0, 8).map(c => movie(c.id)))).filter(Boolean)
      : list;
    const hit = pick(pool, title, year, director);
    if (hit) return hit;
  }
  return null;
}

async function tvmazeJson(pathname) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch('https://api.tvmaze.com' + pathname, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function tvmazeFind(title, year) {
  const res = await tvmazeJson('/search/shows?q=' + encodeURIComponent(title));
  if (!Array.isArray(res) || !res.length) return null;
  const wantYear = Number(year) || 0;
  let best = null, bestScore = 0;
  for (const row of res) {
    const s = row && row.show;
    if (!s || !s.id) continue;
    const ts = titleScore(s.name, title);
    if (ts < 0.78) continue;
    const cy = Number(String(s.premiered || '').slice(0, 4)) || 0;
    if (wantYear && cy && Math.abs(wantYear - cy) > 2) continue;
    const sc = ts * 2 + (wantYear && cy === wantYear ? 0.4 : 0) + Math.min(0.3, (row.score || 0) * 0.1);
    if (sc > bestScore) { bestScore = sc; best = s; }
  }
  if (!best) return null;
  const imgs = await tvmazeJson('/shows/' + best.id + '/images');
  let backdrop = '', poster = (best.image && (best.image.original || best.image.medium)) || '';
  if (Array.isArray(imgs)) {
    const bg = imgs.find(x => x && x.type === 'background' && x.resolutions && x.resolutions.original && x.resolutions.original.url)
      || imgs.find(x => x && x.type === 'banner' && x.resolutions && x.resolutions.original && x.resolutions.original.url);
    if (bg) backdrop = bg.resolutions.original.url;
    if (!poster) {
      const p = imgs.find(x => x && x.type === 'poster' && x.resolutions && x.resolutions.original && x.resolutions.original.url);
      if (p) poster = p.resolutions.original.url;
    }
  }
  if (!backdrop && !poster) return null;
  return {
    id: best.id,
    type: 'tv',
    title: best.name,
    year: Number(String(best.premiered || '').slice(0, 4)) || 0,
    backdrop: backdrop || poster,
    poster,
    directors: [],
  };
}

let WARM_AT = 0;
function warm() {
  if (!AUTH.token && !AUTH.apiKey) return;
  const now = Date.now();
  if (now - WARM_AT < 20000) return;
  WARM_AT = now;
  tmdbJson('/configuration?language=en-US');
}

async function find(title, year, director, kind) {
  const key = (kind || '') + '|' + norm(title) + '|' + (year || '') + '|' + normName(director);
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.t < TTL) return hit.a;

  let out = null;
  if (kind === 'tv') {
    out = await tvmazeFind(title, year);
  }
  if (!out && (AUTH.token || AUTH.apiKey)) {
    const best = await search(title, year, director);
    if (best) {
      out = {
        id: best.id,
        type: 'movie',
        title: best.title,
        year: Number(String(best.release_date || '').slice(0, 4)) || 0,
        backdrop: best.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + best.backdrop_path : '',
        poster: best.poster_path ? 'https://image.tmdb.org/t/p/w780' + best.poster_path : '',
        directors: directors(best),
      };
    }
  }
  if (!out && kind !== 'tv') {
    out = await tvmazeFind(title, year);
  }

  if (CACHE.size > 300) CACHE.clear();
  CACHE.set(key, { t: Date.now(), a: out });
  return out;
}

module.exports = { find, warm, hasAuth: () => !!(AUTH.token || AUTH.apiKey), norm, titleScore };
