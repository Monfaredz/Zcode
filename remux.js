/**
 * remux.js — تبدیل MKV/فرمت‌های دیگر به MP4 سمت سرور
 *
 * چرا سمت سرور؟  ffmpeg.wasm در مرورگر باید کل فایل را در RAM دانلود کند
 * (یک فیلم ۲ گیگابایتی مرورگر را می‌کُشد) و تبدیلش هم چند دقیقه طول می‌کشد.
 * اینجا ffmpeg روی خود سیستم اجرا می‌شود، پس سریع است و RAM کافی دارد.
 *
 * دو حالت:
 *   stream → MP4 تکه‌تکه (fragmented) مستقیم به مرورگر؛ پخش چند ثانیه‌ای
 *   file   → کل فایل روی دیسک با faststart؛ بعدش جابه‌جایی (seek) کاملاً دقیق
 *
 * اگر کدک‌ها در MP4 جا نشوند (مثلاً صدای DTS یا تصویر VP9) خودکار به
 * رمزگذاری مجدد (libx264/aac) می‌افتیم.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

// ---------- پیدا کردن ffmpeg ----------
// اول مسیری که کاربر در RubiPaths.txt گذاشته، بعد مسیرهای رایج، بعد PATH.
const FFMPEG_EXTRA = [
  'D:\\subziya-v7test\\ffmpeg.exe',
  'C:\\Program Files\\SnapDownloader\\resources\\win\\ffmpeg.exe',
  'C:\\Program Files\\BlueStacks_nxt\\ffmpeg.exe',
  'C:\\ffmpeg\\bin\\ffmpeg.exe',
  path.join(os.homedir(), 'scoop', 'apps', 'ffmpeg', 'current', 'bin', 'ffmpeg.exe'),
];

let _ffmpeg;
function ffmpegPath() {
  if (_ffmpeg !== undefined) return _ffmpeg;

  const tryPaths = [];
  try {
    const f = path.join(os.programData || 'C:\\ProgramData', 'RubiPaths.txt');
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach(line => {
      const [name, ...rest] = line.split('|');
      if (name && name.trim().toUpperCase() === 'FFMPEG' && rest.length) {
        tryPaths.push(rest.join('|').trim());
      }
    });
  } catch (e) {}

  tryPaths.push(...FFMPEG_EXTRA);

  _ffmpeg = null;
  for (const p of tryPaths) {
    try { if (p && fs.existsSync(p)) { _ffmpeg = p; break; } } catch (e) {}
  }
  if (!_ffmpeg) {
    // آخرین شانس: PATH
    const which = process.env.PATH.split(path.delimiter).map(d => path.join(d, 'ffmpeg.exe'));
    for (const p of which) {
      try { if (fs.existsSync(p)) { _ffmpeg = p; break; } } catch (e) {}
    }
  }
  return _ffmpeg;
}

// ---------- کش دیسک ----------
const CACHE = path.join(__dirname, '.moviecache');
try { fs.mkdirSync(CACHE, { recursive: true }); } catch (e) {}

const jobs = new Map();   // key → { status, pct, bytes, total, file, mode, err }

function jobKey(url) {
  return require('crypto').createHash('sha1').update(url).digest('hex').slice(0, 24);
}
function jobFile(url) { return path.join(CACHE, jobKey(url) + '.mp4'); }
/** مسیر فایل کش از روی خودِ کلید (بدون دوباره هش کردن) */
function fileByKey(key) { return path.join(CACHE, String(key) + '.mp4'); }

/**
 * کلید کش باید قابلیت‌های مرورگر را هم در خود داشته باشد، چون خروجی ffmpeg
 * بسته به caps فرق می‌کند: با یک مرورگر HEVC‌دار فایل copy می‌شود (سریع)،
 * با مرورگری که HEVC ندارد رمزگذاری مجدد می‌شود. اگر کلید یکی بود،
 * مرورگر دوم فایل copy را تحویل می‌گرفت و تصویر نمی‌آمد.
 */
function capSig(caps) {
  if (!caps) return 'x';            // نامشخص
  if (caps.has && caps.has('*')) return 'a';
  return [...caps].sort().join(',') || 'n';
}
function jobKeyFor(url, caps) { return jobKey(url + '|' + capSig(caps)); }

/** اگر قبلاً کامل تبدیل شده و فایل سالم است، آدرسش را برمی‌گرداند */
function cachedReady(url, caps) {
  const f = fileByKey(jobKeyFor(url, caps));
  try {
    const st = fs.statSync(f);
    if (st.isFile() && st.size > 1024) return { file: f, size: st.size };
  } catch (e) {}
  return null;
}

// ---------- تشخیص کدک با ffmpeg -i (چون ffprobe نداریم) ----------
// خروجی روی stderr است و شکلش شبیه این است:
//   Stream #0:0: Video: h264 (High), yuv420p, 1280x720
//   Stream #0:1: Audio: ac3 (AC-3), 48000 Hz, stereo
function probe(url, cb) {
  const ff = ffmpegPath();
  if (!ff) return cb(null, null);

  // فقط هدرهای فایل را می‌خوانیم و بلافاصله جمع می‌کنیم؛
  // ffmpeg اطلاعات کدک را قبل از اولین فریم روی stderr می‌نویسد.
  const args = ['-hide_banner', '-loglevel', 'info']
    .concat(/^https?:/i.test(url) ? ['-user_agent', 'Filmju'] : [])
    .concat(['-i', url]);
  const p = spawn(ff, args, { windowsHide: true });
  let err = '';
  p.stderr.on('data', d => { if (err.length < 20000) err += d.toString(); });
  const done = () => {
    const v = /Stream #\d+:\d+.*?: Video: ([a-zA-Z0-9_]+)/.exec(err);
    const a = /Stream #\d+:\d+.*?: Audio: ([a-zA-Z0-9_]+)/.exec(err);
    const dur = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(err);
    let duration = 0;
    if (dur) duration = (+dur[1]) * 3600 + (+dur[2]) * 60 + parseFloat(dur[3]);
    cb({ video: v ? v[1] : '', audio: a ? a[1] : '', duration, raw: err });
  };
  p.on('error', () => cb(null, null));
  p.on('close', done);
}

/**
 * کدک‌هایی که می‌شود بدون افت کیفیت داخل MP4 گذاشت.
 * اگر ویدیو/صدا بیرون از این‌ها بود، باید رمزگذاری مجدد شود.
 * توجه: mpeg4 (DivX/Xvid) عمداً اینجا نیست — توی MP4 مرورگرها قابل پخش نیست.
 */
const COPY_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9']);
const COPY_AUDIO = new Set(['aac', 'ac3', 'eac3', 'mp3', 'opus']);

/**
 * مهم: حتی اگر کدک داخل MP4 جا شود، ممکن است مرورگر نتواندش را رمزگشایی کند.
 * مثلاً HEVC داخل MP4 هست ولی خیلی از نسخه‌های Chrome/Firefox رمزگشایی HEVC ندارند
 * و فقط صدا پخش می‌شود (صفحه‌ی سیاه). برای همین کلاینت فهرست کدک‌هایی که
 * واقعاً پخش می‌کند را می‌فرستد و اگر کدک در آن فهرست نبود، رمزگذاری مجدد می‌کنیم.
 *
 * caps = Set مثل ['h264','aac'] یا null (نامشخص → فقط تست ظرف MP4)
 */
function videoOkFor(video, caps) {
  if (!COPY_VIDEO.has(video)) return false;
  if (!caps) return true;                       // فقط مطمئن نیستیم، copy می‌کنیم
  if (caps.has('*')) return true;               // مرورگر همه‌چیز را پخش می‌کند
  return caps.has(video);
}
function audioOkFor(audio, caps) {
  if (!COPY_AUDIO.has(audio)) return false;
  if (!caps) return true;
  if (caps.has('*')) return true;
  return caps.has(audio);
}
function canCopyBoth(video, audio, caps) {
  return videoOkFor(video, caps) && audioOkFor(audio, caps);
}

/** MP4 با ffmpeg از چه فرمت‌هایی مستقیم خوانده می‌شود؟ */
const NEEDS_WORK = new Set(['mkv', 'avi', 'wmv', 'flv', 'ts', 'm2ts', 'mpg', 'mpeg', 'rmvb', 'rm', 'vob', 'mov', '3gp', 'ogv', 'divx', 'asf', 'f4v']);

function extOf(url) {
  const clean = String(url).split(/[?#]/)[0];
  const m = /\.([a-z0-9]{2,5})$/i.exec(clean);
  return m ? m[1].toLowerCase() : '';
}

/** آیا این فایل را مرورگر مستقیم پخش می‌کند؟ */
function browserCanPlay(url, info) {
  const e = extOf(url);
  if (['mp4', 'm4v', 'webm', 'mov', 'ogv', 'ogg'].includes(e)) return true;
  // پسوند نامعتبر است ولی کدک‌ها سازگارند → MP4 معمولاً امن است
  if (!NEEDS_WORK.has(e) && info && COPY_VIDEO.has(info.video) && COPY_AUDIO.has(info.audio)) return true;
  return false;
}

/** آرگومان‌های ffmpeg برای تبدیل به MP4 */
function buildArgs(url, info, dest, caps) {
  const common = ['-hide_banner', '-loglevel', 'error', '-y'];
  // این گزینه‌ها فقط برای ورودی‌های شبکه معنا دارند؛ روی فایل محلی خطا می‌دهند
  const read = /^https?:/i.test(url)
    ? ['-user_agent', 'Filmju',
       '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5']
    : [];

  const v = info && info.video;
  const a = info && info.audio;
  const canCopy = canCopyBoth(v, a, caps);

  let codec;
  if (canCopy) {
    // فقط ظرف MKV→MP4 عوض می‌شود؛ بدون افت کیفیت و خیلی سریع.
    // HEVC حتماً باید تگ hvc1 بگیرد وگرنه مرورگرها آن را «hev1» می‌خوانند و رد می‌کنند.
    codec = ['-c', 'copy'];
    if (v === 'hevc') codec = ['-c:v', 'copy', '-tag:v', 'hvc1', '-c:a', 'copy'];
  } else {
    // مرورگر یا ظرف نمی‌تواند → رمزگذاری مجدد به چیزی که همه پخش می‌کنند
    codec = [
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-profile:v', 'high', '-level', '4.1',
      '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    ];
    if (!v) codec = ['-vn', '-c:a', 'aac', '-b:a', '160k', '-ac', '2'];
  }

  if (dest) {
    // faststart یعنی moov اول فایل قرار می‌گیرد تا مرورگر بدون
    // دانلود کل فایل بتواند مدت‌زمان را بفهمد و seek دقیق کار کند.
    // ‎-progress pipe:1 گزارش پیشرفت را روی stdout می‌فرستد (فایل روی dest است
    // پس stdout آزاد است و با جریان ویدیو قاطی نمی‌شود).
    return [...common, ...read, '-i', url, ...codec,
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', '-f', 'mp4', dest];
  }
  // حالت استریم: MP4 تکه‌تکه که بدون دانلود کل فایل پخش می‌شود
  return [...common, ...read, '-i', url, ...codec,
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration', '2000000',
    '-f', 'mp4', 'pipe:1'];
}

/** آیا این خطا یعنی «کدک جا نشد» و باید رمزگذاری مجدد کنیم؟ */
function isCopyFailure(msg) {
  return /could not find tag|could not write header|Invalid data found|not supported|Unsupported codec|does not contain any stream|Error initializing output stream/i.test(msg);
}

/**
 * تبدیل کامل روی دیسک با گزارش پیشرفت.
 * onProgress({ pct, bytes, total, duration, error, done })
 * caps = Set کدک‌هایی که مرورگر کاربر واقعاً رمزگشایی می‌کند (یا null)
 */
/**
 * netUrl: آدرسی که ffmpeg باید از آن بخواند. معمولاً همان url است، ولی وقتی
 * گواهی https میزبان خراب است نسخه‌ی http داده می شود تا کلید کش عوض نشود.
 */
function remuxToFile(url, onProgress, caps, netUrl) {
  const src = netUrl || url;
  const key = jobKeyFor(url, caps);
  const ready = cachedReady(url, caps);
  if (ready) {
    onProgress({ pct: 100, bytes: ready.size, total: ready.size, cached: true });
    return { key, file: ready.file, alreadyDone: true };
  }

  const ff = ffmpegPath();
  if (!ff) {
    return { error: 'ffmpeg نصب نیست. مسیر آن را در C:\\ProgramData\\RubiPaths.txt با قالب FFMPEG|<مسیر> بنویسید.' };
  }

  const dest = fileByKey(key);
  const tmp = dest + '.part';
  const job = jobs.get(key) || { status: 'starting', pct: 0, bytes: 0, total: 0, file: dest };
  jobs.set(key, job);

  /** یک بار اجرای ffmpeg؛ forceCopy را عوض می‌کنیم تا در صورت شکست
      رمزگذاری بدون افت را با رمزگذاری مجدد تکرار کنیم. */
  const launch = (info, forceCopy, cb) => {
    job.status = 'working';
    const args = buildArgs(src, info, tmp, caps);
    // اگر اولین تلاش با copy شکست خورد و اصلاً copy نکرده بودیم، حالا
    // با رمزگذاری مجدد دوباره امتحان می‌کنیم
    if (!forceCopy) {
      const i = args.indexOf('-c');
      if (i >= 0 && args[i + 1] === 'copy') args.splice(i, 2);
    }
    onProgress({ pct: 0, bytes: 0, duration: info.duration || 0 });

    const p = spawn(ff, args, { windowsHide: true });
    let stderr = '', pending = '';

    // ffmpeg با -progress اطلاعات دقیق زمان و بایت می‌دهد (روی stdout متنی)
    p.stderr.on('data', d => { if (stderr.length < 8000) stderr += d.toString(); });
    p.stdout.on('data', d => {
      pending += d.toString();
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const t = /^out_time_ms=(-?\d+)/.exec(line);
        const s = /^total_size=(\d+)/.exec(line);
        if (t && info.duration && +t[1] > 0) {
          const secs = (+t[1]) / 1000000;
          job.pct = Math.max(0, Math.min(100, (secs / info.duration) * 100));
          onProgress({ pct: job.pct, duration: info.duration });
        }
        if (s && +s[1] > job.bytes) {
          job.bytes = +s[1];
          onProgress({ pct: job.pct, bytes: job.bytes, duration: info.duration });
        }
      }
    });

    p.on('error', e => { job.status = 'error'; job.err = e.message; cb(e.message); });
    p.on('close', code => {
      if (code === 0) {
        try { fs.renameSync(tmp, dest); } catch (e) { /* اگر نشد همان .part می‌ماند */ }
        let size = 0;
        try { size = fs.statSync(dest).size; } catch (e) {}
        job.status = 'done'; job.pct = 100; job.bytes = size; job.total = size;
        cb(null, { file: dest, size, duration: info.duration });
      } else if (forceCopy) {
        job.status = 'error';
        job.err = stderr.split('\n').filter(Boolean).slice(-2).join(' ') || ('ffmpeg exit ' + code);
        try { fs.unlinkSync(tmp); } catch (e) {}
        cb(job.err);
      } else {
        // رمزگذاری بدون افت شکست خورد → با رمزگذاری مجدد تکرار کن
        launch(info, true, cb);
      }
    });
  };

  probe(src, (probed) => {
    const info = Object.assign({ video: '', audio: '', duration: 0 }, probed || {});
    // اگر کاربر گفته کدک‌هایش را نمی‌تواند رمزگشایی کند، مستقیم رمزگذاری مجدد
    launch(info, !canCopyBoth(info.video, info.audio, caps), (err, out) => {
      if (err) return onProgress({ error: err });
      onProgress({ pct: 100, bytes: out.size, total: out.size, done: true, duration: out.duration });
    });
  });

  return { key, file: dest, streaming: true };
}

/** وضعیت کارهای در جریان */
function status() {
  const out = {};
  jobs.forEach((v, k) => { out[k] = v; });
  return out;
}

function jobStatus(key) { return jobs.get(key) || null; }

module.exports = {
  ffmpegPath,
  probe,
  extOf,
  browserCanPlay,
  buildArgs,
  NEEDS_WORK,
  COPY_VIDEO,
  COPY_AUDIO,
  canCopyBoth,
  capSig,
  CACHE,
  jobKey,
  jobKeyFor,
  jobFile,
  fileByKey,
  cachedReady,
  remuxToFile,
  jobStatus,
  status,
  isCopyFailure,
};