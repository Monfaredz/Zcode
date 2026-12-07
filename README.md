<div align="center">

# 🎬 Z Code UI — Unified Edition

**رابط کاربری سبک، یکپارچه و مدرن برای جستجو، فیلتر پخش و تماشای فیلم و سریال**

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-FCD535?style=for-the-badge)
![UI](https://img.shields.io/badge/Design-Cinema%20%2B%20Liquid%20Glass-0B0B0B?style=for-the-badge)

</div>

---

## ✨ پیش‌نمایش (Preview)

<p align="center">
  <img src="./assets/preview.png" alt="Z Code UI Home & Hero Slider" width="100%" />
</p>

<details>
<summary>🔍 مشاهدهٔ پیش‌نمایش جستجوی زنده و فیلتر پخش در مرورگر</summary>
<br />
<p align="center">
  <img src="./assets/search.png" alt="Z Code UI Live AJAX Search & Playback Filter" width="100%" />
</p>
</details>

---

## 🚀 ویژگی‌ها

- **کاتالوگ و جستجوی یکپارچه**: تمام فیلم‌ها و سریال‌ها در یک صفحه جمع‌آوری شده و با تایپ در پنجرهٔ جستجو، نتایج به‌صورت زنده نمایش داده می‌شوند.
- **فیلتر وضعیت پخش**: جداسازی آنی عناوین بر اساس:
  - `▶ پخش در مرورگر` (پخش مستقیم + تبدیل خودکار)
  - `⚡ پخش مستقیم` (MP4 آماده بدون نیاز به تبدیل)
  - `🖥 پلیر بیرونی` (VLC / PotPlayer / KMPlayer)
- **طراحی سینمایی و Liquid Glass**: هیرو اسلایدر تمام‌عرض با سوایپر، منوی پایین با لنز شیشه‌ای لغزنده (الهام‌گرفته از Glisse) و چیدمان کاملاً ریسپانسیو برای دسکتاپ، تبلت و موبایل.
- **تبدیل خودکار ویدیو سمت سرور**: تبدیل فرمت‌های غیرمرورگری (مثل MKV) به MP4 با `ffmpeg` و کش محلی برای seek دقیق.
- **پلی‌لیست‌های شخصی**: ساخت و مدیریت پلی‌لیست‌های محلی با کاور موزاییکی بدون نیاز به حساب کاربری یا ورود.
- **فوق‌العاده سبک**: بدون هیچ وابستگی خارجی (`npm install` لازم نیست).

---

## ⚡ اجرای سریع (Quick Start)

### روش ۱: اجرای مستقیم با Node.js (همهٔ سیستم‌عامل‌ها)

نیازمند **Node.js 18+** است:

```bash
git clone <your-repo-url>
cd <repo-folder>
node server.js
```

سپس در مرورگر آدرس زیر را باز کنید:

```text
http://localhost:8080/
```

### روش ۲: اجرا در ویندوز (تک‌کلیک)

- فایل `start.bat` را اجرا کنید؛ پورت آزاد را خودکار پیدا کرده و مرورگر را باز می‌کند.
- یا در صورت استفاده از فایل اجرایی مستقل (`ZCodeUI.exe` از بخش Releases)، فقط روی آن دبل‌کلیک کنید (بدون نیاز به نصب Node.js).

---

## ☁️ دیپلوی آنلاین (Deploy)

چون این پروژه دارای سرور پروکسی داخلی (`server.js`) است، روی سرویس‌های رایگان Node.js مثل **Render** یا **Koyeb** به‌راحتی اجرا می‌شود:

- **Start Command:** `npm start` یا `node server.js`
- **Port:** متغیر محیطی `PORT` به‌صورت خودکار پشتیبانی می‌شود.

---

<div align="center">
<sub>ساخته‌شده با ❤️ توسط <b>ZIYA</b></sub>
</div>
