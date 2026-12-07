/**
 * پلی‌لیست — فهرست‌های ساخت‌دست کاربر، بدون محدودیت منبع.
 *
 * ذخیره‌گاه:  %LOCALAPPDATA%\ZCodeUI\playlists.json
 * (بیرون از پوشهٔ پروژه — هر فایلی که داخل پوشهٔ پروژه باشد از طریق
 *  شاخهٔ استاتیکِ server.js روی شبکهٔ محلی قابل دانلود است.)
 *
 * مسیرها (همه JSON، همه no-store):
 *   GET  /api/pl/list              فهرست پلی‌لیست‌ها + شمارش + چهار کاور
 *   GET  /api/pl/get?id=           یک پلی‌لیست با آیتم‌ها
 *   POST /api/pl/create            {name, owner}
 *   POST /api/pl/rename            {id, name}
 *   POST /api/pl/delete            {id}
 *   POST /api/pl/add               {id, item, owner}
 *   POST /api/pl/remove            {id, key}
 *   POST /api/pl/where             {src, id}   → آیتم در کدام پلی‌لیست‌ها هست
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const STATE_DIR  = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZCodeUI');
const STATE_FILE = path.join(STATE_DIR, 'playlists.json');

const MAX_BODY  = 512 * 1024;   // بدنهٔ درخواست
const MAX_LISTS = 80;
const MAX_ITEMS = 400;

const SOURCES = { delfan: 1, donya: 1, bolbol: 1, nextmovie: 1 };

let db = null;

function str(v, max) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max || 200);
}

function id() {
  return 'pl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function cleanItem(x) {
  if (!x || !SOURCES[x.src]) return null;
  const sid = str(x.id, 64);
  if (!sid) return null;
  const poster = str(x.poster, 600);
  return {
    key:    x.src + ':' + sid,
    src:    x.src,
    id:     sid,
    title:  str(x.title, 200) || 'بدون عنوان',
    poster: /^https?:\/\//i.test(poster) ? poster : '',
    year:   str(x.year, 8),
    imdb:   str(x.imdb, 10),
    kind:   str(x.kind, 16),
    by:     str(x.by, 40),
    added:  Date.now(),
  };
}

function find(d, q) {
  if (!d) return null;
  for (const p of d.playlists) if (p.id === q) return p;
  return null;
}

function load() {
  if (db) return db;
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const list = Array.isArray(j.playlists) ? j.playlists : [];
    db = { v: 1, playlists: list.filter(p => p && p.id && Array.isArray(p.items)).map(p => ({
      id: str(p.id, 32),
      name: str(p.name, 60) || 'بی‌نام',
      owner: str(p.owner, 40),
      created: Number(p.created) || Date.now(),
      items: p.items.slice(0, MAX_ITEMS).map(cleanItem).filter(Boolean),
    })) };
  } catch (e) {
    db = { v: 1, playlists: [] };
  }
  return db;
}

// نوشتن اتمی: فایل موقت بعد rename — همان الگویی که remux.js برای خروجی ffmpeg می‌زند.
function save(d) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d || db), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    console.log('  ! playlists save failed: ' + e.message);
  }
}

function meta(p) {
  return {
    id: p.id,
    name: p.name,
    owner: p.owner,
    created: p.created,
    count: p.items.length,
    covers: p.items.slice(0, 4).map(x => ({ s: x.src, p: x.poster })).filter(c => c.p),
  };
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_BODY) return reject(new Error('بدنهٔ درخواست خیلی بزرگ است'));
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('بدنهٔ درخواست خیلی بزرگ است')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('بدنهٔ JSON معتبر نیست')); }
    });
  });
}

async function post(req, res, name, deps) {
  let b;
  try { b = await deps.readBody(req); }
  catch (e) { return json(res, 413, { ok: false, error: e.message }); }
  const d = await deps.load();

  if (name === 'create') {
    if (d.playlists.length >= MAX_LISTS) return json(res, 409, { ok: false, error: 'حداکثر ' + MAX_LISTS + ' پلی‌لیست' });
    const nm = str(b.name, 60);
    if (!nm) return json(res, 400, { ok: false, error: 'نام پلی‌لیست لازم است' });
    const p = { id: id(), name: nm, owner: str(b.owner, 40), created: Date.now(), items: [] };
    d.playlists.push(p);
    await deps.save(d);
    return json(res, 200, { ok: true, playlist: meta(p) });
  }

  if (name === 'rename') {
    const p = find(d, str(b.id, 32));
    if (!p) return json(res, 404, { ok: false, error: 'پلی‌لیست پیدا نشد' });
    const nm = str(b.name, 60);
    if (!nm) return json(res, 400, { ok: false, error: 'نام پلی‌لیست لازم است' });
    p.name = nm;
    await deps.save(d);
    return json(res, 200, { ok: true, playlist: meta(p) });
  }

  if (name === 'delete') {
    const p = find(d, str(b.id, 32));
    if (!p) return json(res, 200, { ok: true });
    d.playlists = d.playlists.filter(x => x.id !== p.id);
    await deps.save(d);
    return json(res, 200, { ok: true });
  }

  if (name === 'add') {
    const p = find(d, str(b.id, 32));
    if (!p) return json(res, 404, { ok: false, error: 'پلی‌لیست پیدا نشد' });
    const it = cleanItem(b.item);
    if (!it) return json(res, 400, { ok: false, error: 'آیتم معتبر نیست' });
    if (b.owner) it.by = str(b.owner, 40);
    const at = p.items.findIndex(x => x.key === it.key);
    if (at >= 0) p.items[at] = it;
    else p.items.push(it);
    if (p.items.length > MAX_ITEMS) p.items.splice(0, p.items.length - MAX_ITEMS);
    await deps.save(d);
    return json(res, 200, { ok: true, added: true, count: p.items.length, playlist: meta(p) });
  }

  if (name === 'remove') {
    const p = find(d, str(b.id, 32));
    if (!p) return json(res, 404, { ok: false, error: 'پلی‌لیست پیدا نشد' });
    const key = str(b.key, 100);
    p.items = p.items.filter(x => x.key !== key);
    await deps.save(d);
    return json(res, 200, { ok: true, count: p.items.length, playlist: meta(p) });
  }

  if (name === 'where') {
    const key = str(b.src, 16) + ':' + str(b.id, 64);
    return json(res, 200, { ok: true, in: d.playlists.filter(p => p.items.some(x => x.key === key)).map(p => p.id) });
  }

  return json(res, 404, { ok: false, error: 'مسیر پلی‌لیست معتبر نیست' });
}

/**
 * هستهٔ منطق، جدا از ذخیره‌گاه.
 *
 * نسخهٔ محلی فایل دیسک را می‌دهد و نسخهٔ Netlify همان شکل داده را روی
 * Netlify Blobs. این‌جوری قرارداد API (مسیرها، حدها، پیام‌های خطا) فقط یک
 * بار نوشته شده و دو نسخه نمی‌توانند با هم فرق کنند.
 */
function buildApi(deps) {
  return async function handle(req, res, url) {
    const p = url.pathname;
    try {
      if (p === '/api/pl/list' && req.method === 'GET') {
        return json(res, 200, { ok: true, playlists: (await deps.load()).playlists.map(meta) });
      }
      if (p === '/api/pl/get' && req.method === 'GET') {
        const pl = find(await deps.load(), str(url.searchParams.get('id'), 32));
        if (!pl) return json(res, 404, { ok: false, error: 'پلی‌لیست پیدا نشد' });
        return json(res, 200, { ok: true, playlist: { id: pl.id, name: pl.name, owner: pl.owner, created: pl.created, items: pl.items } });
      }
      if (req.method === 'POST' && /^\/api\/pl\/(create|rename|delete|add|remove|where)$/.test(p)) {
        return await post(req, res, p.split('/')[3], deps);
      }
      return json(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message || 'خطای پلی‌لیست' });
    }
  };
}

const handle = buildApi({ load, save, readBody });

// handle/STATE_* برای خود سرور؛ buildApi و اعتبارسنج‌ها برای نسخهٔ Netlify
// است که همان منطق را روی Netlify Blobs می‌نشاند و نباید چیزی را دوباره
// بنویسد.
module.exports = {
  handle, buildApi, STATE_FILE, STATE_DIR,
  cleanItem, meta, str, newId: id, MAX_LISTS, MAX_ITEMS, MAX_BODY, SOURCES,
};
