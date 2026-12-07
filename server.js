/**
 * فیلمیو — سرور محلی (بدون نیاز به PHP)
 * اجرا:  node server.js
 * سپس:  http://localhost:8080
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const REMUX = require('./remux.js');
const NM = require('./provider1.js');
const NINE = require('./provider2.js');
const PL = require('./playlists.js');

const PORT = process.env.PORT || 8080;
const BASE = 'http://downloadfilesdirectlinktest.ir';
const KEY  = 'a7ed9scqfdcoixoec2yi4c0xb6nuqi4ssirp&';
const ALLOW = ['/app/wiinnap/users', '/app/wiinnap/vv1'];

const TMDB = require('./tmdb.js');

// ---- دنیای سریال: API دوم (فقط GET، بدون کلید) ----
const DS_BASE  = process.env.DS_BASE || 'https://donya-api.top';
const DS_ALLOW = ['/home_feed', '/movies', '/top250/'];

// ---- پلیرها: همان مسیرهایی که اپ فیلمیو از RubiPaths.txt می‌خواند ----
const PLAYERS = {
  vlc:  'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
  pot:  'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe',
  km:   'C:\\Program Files\\KMPlayer\\KMPlayer.exe',
};

// خواندن RubiPaths.txt (مثل خود اپ) — مسیرهای سفارشی کاربر
function loadPlayerPaths() {
  const f = path.join(os.programData || 'C:\\ProgramData', 'RubiPaths.txt');
  const out = {};
  try {
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach(line => {
      const [name, ...rest] = line.split('|');
      if (name && rest.length) {
        const p = rest.join('|').trim();
        if (!p) return;
        const k = name.trim().toUpperCase();
        if (k === 'VLC')       out.vlc = p;
        if (k === 'POT')       out.pot = p;
        if (k === 'KMPLAYER')  out.km  = p;
      }
    });
  } catch (e) { /* فایل نیست — از پیش‌فرض‌ها استفاده می‌کنیم */ }
  return Object.assign({}, PLAYERS, out);
}

function playerPath(which) {
  const map = loadPlayerPaths();
  const p = map[which];
  return (p && fs.existsSync(p)) ? p : null;
}

const UA = 'Filmju';

/** درخواست GET به http/https با دنبال‌کردن ریدایرکت‌ها (پوستر و ویدیوی دنیای سریال HTTPS هستند) */
function upReq(u, headers, hops, cb, onErr) {
  const lib = u.protocol === 'https:' ? https : http;
  const opts = {
    hostname: u.hostname,
    port:     u.port || (u.protocol === 'https:' ? 443 : 80),
    path:     encodeURI(u.pathname + u.search),
    method:   'GET',
    headers,
  };
  const rq = lib.request(opts, res => {
    const loc = res.headers.location;
    if (res.statusCode >= 300 && res.statusCode < 400 && loc && (hops || 0) < 5) {
      res.resume();
      let next;
      try { next = new URL(loc, u); } catch (e) { return onErr && onErr(e); }
      return upReq(next, headers, (hops || 0) + 1, cb, onErr);
    }
    cb(res);
  });
  rq.on('error', e => {
    // گواهی https این میزبان خراب است؟ همان درخواست را روی http تکرار می کنیم
    if (isCertError(e) && u.protocol === 'https:' && (hops || 0) < 5) {
      rememberPlain(u);
      return upReq(plainUrl(u), headers, (hops || 0) + 1, cb, onErr);
    }
    onErr && onErr(e);
  });
  rq.end();
  return rq;
}

/* ---- گواهی https بعضی میزبان های رسانه منقضی می شود ----
   همان فایل روی http هم سرو می شود، ولی VLC و ffmpeg خودشان گواهی را بررسی
   می کنند و فایل باز نمی شود. میزبان را یک بار بررسی و ده دقیقه کش می کنیم تا
   پلیر آدرسی بگیرد که واقعاً باز می شود. */
const SCHEME = new Map();                 // hostname -> { plain, at }
const SCHEME_TTL = 10 * 60 * 1000;

function isCertError(e) {
  const c = String((e && e.code) || '');
  return c.indexOf('CERT_') === 0 || c === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
         c === 'SELF_SIGNED_CERT_IN_CHAIN' || c === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
         c === 'ERR_TLS_CERT_ALTNAME_INVALID';
}

function plainUrl(u) {
  const f = new URL(u);
  f.protocol = 'http:';
  if (f.port === '443') f.port = '';
  return f;
}

function rememberPlain(u) {
  try { SCHEME.set(u.hostname, { plain: true, at: Date.now() }); } catch (e) {}
}

function pickMediaUrl(media) {
  return chain(media, 0);
}

/** یک گام درخواست، بدون دنبال کردن ریدایرکت؛ فقط هدرهای پاسخ خوانده می شود. */
function probeOnce(u) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const rq = lib.request({
      hostname: u.hostname,
      port:     u.port || (u.protocol === 'https:' ? 443 : 80),
      path:     encodeURI(u.pathname + u.search),
      method:   'GET',
      headers:  { 'User-Agent': 'Filmju', 'Accept': '*/*', 'Range': 'bytes=0-0' },
    }, r => {
      const loc = r.headers.location;
      const status = r.statusCode || 0;
      const type = String(r.headers['content-type'] || '');
      const len = String(r.headers['content-length'] || '');
      r.destroy();
      resolve({ status, location: loc, type, len, timeout: false });
    });
    // کندی یعنی گواهی مشکلی نداشته؛ فقط خطای گواهی باعث تغییر پروتکل می شود
    rq.setTimeout(8000, () => {
      rq.destroy();
      resolve({ status: 0, location: null, type: '', len: '', timeout: true });
    });
    rq.on('error', reject);
    rq.end();
  });
}

/**
 * آدرس نهایی که خود پلیر (VLC/ffmpeg) می تواند باز کند: ریدایرکت ها دنبال می شوند
 * و اگر گواهی یکی از میزبان ها خراب باشد، فقط همان گام روی http می رود. آدرس نهایی
 * برگردانده می شود تا پلیر دوباره به گواهی خراب نخورد.
 */
function chain(media, hop) {
  let u;
  try { u = new URL(media); } catch (e) { return Promise.resolve(media); }

  const cached = SCHEME.get(u.hostname);
  const stale  = !cached || Date.now() - cached.at >= SCHEME_TTL;
  const target = (u.protocol === 'https:' && cached && !stale && cached.plain)
    ? plainUrl(u) : u;

  const after = res => {
    if (target.protocol === 'https:' && !res.timeout) {
      SCHEME.set(target.hostname, { plain: false, at: Date.now() });
    }
    if (res.location && hop < 5) {
      let next;
      try { next = new URL(res.location, target); } catch (e) { return target.toString(); }
      return chain(next.toString(), hop + 1);
    }
    return target.toString();
  };

  return probeOnce(target).then(after, err => {
    if (target.protocol !== 'https:' || !isCertError(err)) return media;
    const alt = plainUrl(u);
    return probeOnce(alt).then(
      res => {
        SCHEME.set(alt.hostname, { plain: true, at: Date.now() });
        return res.location && hop < 5
          ? chain(new URL(res.location, alt).toString(), hop + 1)
          : alt.toString();
      },
      () => media                      // http هم پاسخ نداد: همان آدرس اولیه
    );
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico':  'image/x-icon',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
  '.woff2':'font/woff2',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // نگهبان: یک درخواست خراب نباید کل سرور را از کار بیندازد.
  // (مثلاً وقتی کاربر وسط استریم صفحه را می‌بندد.)
  res.on('error', e => { /* EPIPE/ERR_STREAM_* بعد از قطع اتصال کاربر */ });
  try { handle(req, res, url); }
  catch (e) {
    console.log('  ! handler error on ' + req.method + ' ' + url.pathname + ': ' + e.message);
    try { if (!res.writableEnded) { res.writeHead(500); res.end(); } } catch (x) {}
  }
});

function handle(req, res, url) {
  // ---- API ping ----
  if (url.pathname === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, base: BASE }));
  }

  // ---- Next Movie (منبع پنجم) ----
  if (url.pathname === '/api/nm' || url.pathname.startsWith('/api/nm/')) {
    NM.handle(req, res, url);
    return;
  }

  // ---- Nine Movie (کاتالوگ نهم) ----
  if (url.pathname === '/api/nine' || url.pathname.startsWith('/api/nine/')) {
    NINE.handle(req, res, url);
    return;
  }

  // ---- پلی‌لیست‌ها (محلی، بین همهٔ دستگاه‌ها مشترک) ----
  if (url.pathname === '/api/pl' || url.pathname.startsWith('/api/pl/')) {
    PL.handle(req, res, url);
    return;
  }

  // ---- API proxy ----
  if (url.pathname === '/api/proxy') {
    let p = url.searchParams.get('path') || '';

    if (!ALLOW.some(a => p.startsWith(a))) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'path not allowed' }));
    }
    if (!p.includes('key=')) {
      p += (p.includes('?') ? '&' : '?') + 'key=' + KEY;
    }

    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const payload = Buffer.concat(chunks);
      const target = BASE + p;

      const opts = {
        hostname: 'downloadfilesdirectlinktest.ir',
        port: 80,
        path: p,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': payload.length,
          'Host': 'downloadfilesdirectlinktest.ir',
        },
      };

      const up = http.request(opts, ur => {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
        });
        ur.pipe(res);
      });

      up.on('error', e => {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message, target }));
      });

      up.end(payload);
    });
    return;
  }

  // ---- دنیای سریال: پروکسی کاتالوگ ----
  if (url.pathname === '/api/ds') {
    const p = url.searchParams.get('path') || '/home_feed';
    if (p.includes('://') || !DS_ALLOW.some(a => p.startsWith(a))) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'path not allowed' }));
    }
    let target;
    try { target = new URL(DS_BASE + p); }
    catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'bad DS_BASE' }));
    }
    return upReq(target, {
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ZCodeUI/1.0',
    }, 0, ur => {
      const type = ur.headers['content-type'] || 'application/json; charset=utf-8';
      res.writeHead(ur.statusCode || 502, {
        'Content-Type': type.indexOf('json') >= 0 ? type : 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
        'Access-Control-Allow-Origin': '*',
      });
      ur.pipe(res);
    }, e => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'دنیای سریال در دسترس نیست', detail: e.message }));
      } else res.end();
    });
  }

  // ---- باز کردن لینک در پلیر دسکتاپ (مثل خود اپ: Process.Start) ----
  if (url.pathname === '/api/open') {
    const which = (url.searchParams.get('p') || 'vlc').toLowerCase();
    const media = url.searchParams.get('url') || '';

    if (!/^https?:\/\//i.test(media)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'bad url' }));
    }
    const exe = playerPath(which);
    if (!exe) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        ok: false,
        error: `پلیر ${which} پیدا نشد. مسیر را در RubiPaths.txt تنظیم کنید.`
      }));
    }
    // آدرسی که خود VLC/PotPlayer بتواند باز کند (گواهی خراب یعنی http)
    return pickMediaUrl(media).then(target => {
      try {
        // VLC: قبل از لینک، هدر User-Agent می‌فرستیم تا سرور اجازه دهد
        const args = which === 'vlc'
          ? ['--http-user-agent=Filmju', target]
          : [target];
        spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, player: exe, url: target }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
  }

  // ---- لیست پلیرهای موجود ----
  if (url.pathname === '/api/players') {
    const avail = {};
    for (const k of Object.keys(PLAYERS)) avail[k] = !!playerPath(k);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(avail));
  }

  // ---- استریم ویدیو با پشتیبانی Range برای پخش در مرورگر ----
  if (url.pathname === '/api/stream') {
    const media = url.searchParams.get('url') || '';
    const caps = parseCaps(url);
    if (!/^https?:\/\//i.test(media)) {
      res.writeHead(400); return res.end('bad url');
    }
    // اگر قبلاً تبدیل شده، فایل محلی را بده (seek دقیق و بدون رمزگذاری مجدد)
    const ready = REMUX.cachedReady(media, caps);
    if (ready) {
      const range = req.headers.range;
      const out = {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': ready.size,
      };
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        let start, end;
        if (m && m[1] === '') {
          const n = m[2] ? parseInt(m[2], 10) : 0;   // «bytes=-N» = N بایت آخر
          start = Math.max(0, ready.size - n);
          end = ready.size - 1;
        } else {
          start = m && m[1] ? parseInt(m[1], 10) : 0;
          end   = m && m[2] ? parseInt(m[2], 10) : ready.size - 1;
        }
        if (isNaN(start) || start >= ready.size) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + ready.size });
          return res.end();
        }
        end = Math.min(end, ready.size - 1);
        out['Content-Range']  = 'bytes ' + start + '-' + end + '/' + ready.size;
        out['Content-Length'] = end - start + 1;
        res.writeHead(206, out);
        return fs.createReadStream(ready.file, { start, end }).pipe(res);
      }
      res.writeHead(200, out);
      return fs.createReadStream(ready.file).pipe(res);
    }

    const u = new URL(media);
    const range = req.headers.range;
    const headers = {
      'User-Agent': 'Filmju',
      'Accept': '*/*',
    };
    if (range) headers.Range = range;

    // همیشه GET — سرورهای این فایل‌سرورها به HEAD جواب نمی‌دهند.
    return upReq(u, headers, 0, ur => {
      const out = {
        'Content-Type'  : ur.headers['content-type'] || 'video/x-matroska',
        'Accept-Ranges' : 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control' : 'no-store',
      };
      ['content-length', 'content-range'].forEach(k => {
        if (ur.headers[k]) out[k] = ur.headers[k];
      });
      res.writeHead(ur.statusCode || 200, out);

      // برای درخواست بدون Range فقط هدرها را می‌فرستیم و جریان را می‌بندیم
      if (!range) { ur.destroy(); }
      else ur.pipe(res);
    }, e => {
      if (!res.headersSent) res.writeHead(502);
      res.end(JSON.stringify({ error: e.message }));
    });
  }

  if (url.pathname === '/api/tmdb') {
    const title = (url.searchParams.get('title') || '').trim();
    const year = (url.searchParams.get('year') || '').trim();
    const director = (url.searchParams.get('director') || '').trim().slice(0, 120);
    const kind = (url.searchParams.get('kind') || '').trim();
    if (!title || title.length > 160) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'bad title' }));
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    TMDB.find(title, year, director, kind).then(a => {
      if (res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, match: a }));
    }).catch(() => {
      if (res.writableEnded) return;
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'tmdb unavailable' }));
    });
    return;
  }

  // ---- تصاویر: پروکسی + کش روی دیسک ----
// دو دلیل: سرور پوسترها CORS نمی‌فرستد و ما رنگ غالب هر پوستر را
// می‌خوانیم تا درخشش کارت‌ها همان رنگ فیلم باشد.
const IMG_CACHE = path.join(__dirname, '.imgcache');
try { fs.mkdirSync(IMG_CACHE, { recursive: true }); } catch (e) {}

  if (url.pathname === '/api/img') {
    const src = url.searchParams.get('url') || '';
    const ref = url.searchParams.get('ref') || '';
    if (!/^https?:\/\//i.test(src)) { res.writeHead(400); return res.end('bad url'); }

    const key = require('crypto')
      .createHash('sha1').update((ref ? ref + '|' : '') + src).digest('hex').slice(0, 24);
    const file = path.join(IMG_CACHE, key);

    // اگر قبلا ذخیره شده، مستقیم پاسخ می‌دهیم
    if (fs.existsSync(file)) {
      let type = 'image/jpeg';
      try { type = fs.readFileSync(file + '.type', 'utf8').trim() || type; } catch (e) {}
      res.writeHead(200, {
        'Content-Type'        : type,
        'Content-Length'      : fs.statSync(file).size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control'       : 'public, max-age=604800',
      });
      return fs.createReadStream(file).pipe(res);
    }

    const u = new URL(src);
    return upReq(u, ref === 'nine'
      ? { 'User-Agent': NINE.UA, 'Accept': 'image/webp,image/*,*/*', 'Referer': NINE.NMV_BASE + '/' }
      : { 'User-Agent': 'Filmju', 'Accept': 'image/webp,image/*,*/*' }, 0, ur => {
      if (ur.statusCode !== 200) { res.writeHead(ur.statusCode || 502); return ur.resume().on('end', () => res.end()); }
      const type = ur.headers['content-type'] || 'image/jpeg';
      const chunks = [];
      ur.on('data', c => chunks.push(c));
      ur.on('end', () => {
        const buf = Buffer.concat(chunks);
        try {
          fs.writeFileSync(file, buf);
          fs.writeFileSync(file + '.type', type);
        } catch (e) { /* کش به اندازه کافی نیست — مهم نیست */ }
        if (res.writableEnded) return;
        res.writeHead(200, {
          'Content-Type'  : type,
          'Content-Length': buf.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control' : 'public, max-age=604800',
        });
        res.end(buf);
      });
    }, e => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  }

  // ============================================================
  //  پلیر وب — تبدیل MKV و فرمت‌های دیگر به MP4 سمت سرور
  //  مرورگر MKV را پخش نمی‌کند، پس اینجا با ffmpeg روی دیسک/استریم
  //  به MP4 تبدیل می‌شود. برخلاف ffmpeg.wasm کل فایل در RAM نمی‌آید.
  // ============================================================

  // ---- وضعیت ffmpeg و قابلیت‌های پخش ----
  if (url.pathname === '/api/ffmpeg') {
    const ff = REMUX.ffmpegPath();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      ok: !!ff, path: ff || null,
      cache: REMUX.CACHE,
      canCopyVideo: [...REMUX.COPY_VIDEO],
      canCopyAudio: [...REMUX.COPY_AUDIO],
      needsWork: [...REMUX.NEEDS_WORK],
    }));
  }

  // کلاینت فهرست کدک‌هایی که مرورگرش واقعاً رمزگشایی می‌کند می‌فرستد.
// مثلاً خیلی از نسخه‌های Chrome HEVC را نمی‌خوانند؛ اگر نفرستیم و فایل
// HEVC باشد، صدا پخش می‌شود ولی تصویر سیاه می‌ماند.
function parseCaps(url) {
  const raw = (url.searchParams.get('caps') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return raw.length ? new Set(raw) : null;
}

  // ---- آیا این فایل در مرورگر پخش می‌شود یا باید تبدیل شود؟ ----
  if (url.pathname === '/api/playable') {
    const media = url.searchParams.get('url') || '';
    const caps = parseCaps(url);
    if (!/^(https?|file):\/\//i.test(media) && !fs.existsSync(media)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'bad url' }));
    }
    const ready = REMUX.cachedReady(media, caps);
    if (ready) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        ok: true, direct: false, cached: true, key: REMUX.jobKeyFor(media, caps), size: ready.size,
      }));
    }
    return pickMediaUrl(media).then(fixed => REMUX.probe(fixed, info => {
      const direct = REMUX.browserCanPlay(media, info);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true, direct,
        key: REMUX.jobKeyFor(media, caps),
        ext: REMUX.extOf(media),
        video: info ? info.video : '',
        audio: info ? info.audio : '',
        duration: info ? info.duration : 0,
        // آیا می‌شود بدون رمزگذاری مجدد (سریع) یا باید دوباره رمزگذاری شود؟
        fast: info ? REMUX.canCopyBoth(info.video, info.audio, caps) : false,
      }));
    }));
  }

  // ---- پخش سریع: MP4 تکه‌تکه مستقیم به مرورگر (چند ثانیه معطلی) ----
  if (url.pathname === '/api/remux') {
    const media = url.searchParams.get('url') || '';
    const caps = parseCaps(url);
    if (!/^(https?|file):\/\//i.test(media) && !fs.existsSync(media)) {
      res.writeHead(400); return res.end('bad url');
    }
    const ff = REMUX.ffmpegPath();
    if (!ff) {
      res.writeHead(501, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'ffmpeg not installed' }));
    }
    return pickMediaUrl(media).then(fixed => REMUX.probe(fixed, info => {
      const args = REMUX.buildArgs(fixed, info, null, caps);   // null یعنی pipe:1
      const p = spawn(ff, args, { windowsHide: true });
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'none',          // استریم زنده Range ندارد
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      let err = '';
      p.stderr.on('data', d => { if (err.length < 4000) err += d.toString(); });
      p.stdout.pipe(res);
      // اگر کاربر زودتر صفحه را بست، ffmpeg را نکش
      res.on('close', () => { try { p.kill(); } catch (e) {} });
      p.on('close', code => {
        if (code !== 0 && !res.writableEnded) res.end();
      });
    }));
  }

  // ---- شروع تبدیل کامل روی دیسک (برای جابه‌جایی دقیق) ----
  if (url.pathname === '/api/remux/start') {
    const media = url.searchParams.get('url') || '';
    const caps = parseCaps(url);
    if (!/^(https?|file):\/\//i.test(media) && !fs.existsSync(media)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'bad url' }));
    }
    const key = REMUX.jobKeyFor(media, caps);
    const st = REMUX.jobStatus(key);
    if (st && (st.status === 'working' || st.status === 'starting')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, key, already: true }));
    }
    const ready = REMUX.cachedReady(media, caps);
    if (ready) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, key, cached: true, size: ready.size }));
    }
    return pickMediaUrl(media).then(fixed => {
      const r = REMUX.remuxToFile(media, () => {}, caps, fixed);
      res.writeHead(r.error ? 501 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r.error ? { error: r.error } : { ok: true, key, file: r.file }));
    });
  }

  // ---- پیشرفت تبدیل ----
  if (url.pathname === '/api/remux/progress') {
    const k = url.searchParams.get('key') || '';
    const st = REMUX.jobStatus(k);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (!st) return res.end(JSON.stringify({ status: 'idle' }));
    let size = 0;
    try { size = fs.statSync(st.file).size; } catch (e) {}
    res.end(JSON.stringify({
      status: st.status, bytes: size, pct: st.pct || 0, error: st.err || null,
    }));
  }

  // ---- سرو فایل تبدیل‌شده با پشتیبانی کامل Range (برای seek) ----
  if (url.pathname === '/api/remux/file') {
    const k = url.searchParams.get('key') || '';
    if (!/^[0-9a-f]{6,40}$/.test(k)) { res.writeHead(400); return res.end('bad key'); }
    const f = REMUX.fileByKey(k);
    // امن: مسیر باید داخل پوشه‌ی کش باشد
    if (!f.startsWith(REMUX.CACHE)) { res.writeHead(400); return res.end('bad key'); }
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not ready'); }

    const size = fs.statSync(f).size;
    const range = req.headers.range;
    const out = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
    };
    // faststart یعنی moov اول فایل است، پس مدت‌زمان را می‌دانیم
    out['Content-Length'] = size;

if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start, end;
      if (m && m[1] === '') {
        // «bytes=-N» یعنی N بایت آخر فایل
        const n = m[2] ? parseInt(m[2], 10) : 0;
        start = Math.max(0, size - n);
        end = size - 1;
      } else {
        start = m && m[1] ? parseInt(m[1], 10) : 0;
        end   = m && m[2] ? parseInt(m[2], 10) : size - 1;
      }
      if (isNaN(start) || start >= size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size });
        return res.end();
      }
      end = Math.min(end, size - 1);
      out['Content-Range']  = 'bytes ' + start + '-' + end + '/' + size;
      out['Content-Length'] = end - start + 1;
      res.writeHead(206, out);
      return fs.createReadStream(f, { start, end }).pipe(res);
    }
    res.writeHead(200, out);
    return fs.createReadStream(f).pipe(res);
  }

  // ---- پاک کردن کش تبدیل ----
  if (url.pathname === '/api/remux/clear') {
    let n = 0;
    try {
      fs.readdirSync(REMUX.CACHE).forEach(fn => {
        try { fs.unlinkSync(path.join(REMUX.CACHE, fn)); n++; } catch (e) {}
      });
    } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, removed: n }));
  }

  // ---- static files ----
  // اگر پاسخ از قبل بسته شده (مثلاً استریم)، چیزی برای سرو کردن نمانده
  if (res.writableEnded) return;

  let f = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.join(__dirname, f);
  if (f === '/zcode.html' || f === '/index.html') TMDB.warm();

  if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404');
  }

  const headers = { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' };
  if (/\.html?$/i.test(f)) headers['Cache-Control'] = 'no-cache';
  res.writeHead(200, headers);
  fs.createReadStream(full).pipe(res);
}

server.listen(PORT, () => {
  // پیام انگلیسی عمدی است: کنسول CMD با chcp پیش‌فرض متن فارسی را خراب می‌کند
  console.log('Filmju server ready on http://localhost:' + PORT);
  console.log('Open: http://localhost:' + PORT + '/');
});