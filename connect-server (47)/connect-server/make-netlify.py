#!/usr/bin/env python3
"""Собирает папку netlify-site/ для загрузки на Netlify (клиент на Netlify, сервер на другом хостинге).

  python make-netlify.py https://chat.example.com

Адрес — где работает server.js (https, с доменом). Дальше:
  1) загрузите папку netlify-site на Netlify (drag&drop на app.netlify.com/drop);
  2) на сервере в settings.env добавьте  ALLOWED_ORIGINS=https://ВАШ-САЙТ.netlify.app
     (без слэша в конце; если несколько адресов — через запятую) и перезапустите сервер.
Только стандартная библиотека Python, интернет не нужен.
"""
import base64, hashlib, os, re, shutil, sys

if len(sys.argv) != 2 or not re.match(r"^https://[A-Za-z0-9.\-]+(:\d+)?/?$", sys.argv[1]):
    sys.exit("Использование: python make-netlify.py https://адрес-вашего-сервера\n(нужен https и доменное имя, без пути)")
srv = sys.argv[1].rstrip("/")
host = srv.split("://", 1)[1]
here = os.path.dirname(os.path.abspath(__file__))
src, out = os.path.join(here, "public"), os.path.join(here, "netlify-site")
shutil.rmtree(out, ignore_errors=True)
shutil.copytree(src, out)

with open(os.path.join(out, "config.js"), "w", encoding="utf-8") as f:
    f.write('window.C0_SERVER = "%s";\n' % srv)

p = os.path.join(out, "index.html")
html = open(p, encoding="utf-8").read()
# config.js должен загрузиться раньше основного скрипта
html = html.replace("<head>", '<head><script src="config.js"></script>', 1)
open(p, "w", encoding="utf-8").write(html)

hashes = []
for m in re.finditer(r"<script(?:\s[^>]*)?>([\s\S]*?)</script>", html):
    if m.group(1).strip():
        hashes.append("'sha256-%s'" % base64.b64encode(hashlib.sha256(m.group(1).encode("utf-8")).digest()).decode())
csp = ("default-src 'self'; script-src 'self' %s; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
       "img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self' %s wss://%s; "
       "frame-ancestors 'none'; base-uri 'none'; form-action 'self'") % (" ".join(hashes), srv, host)
with open(os.path.join(out, "_headers"), "w", encoding="utf-8") as f:
    f.write("/*\n  Content-Security-Policy: %s\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n"
            "  Referrer-Policy: no-referrer\n  Permissions-Policy: microphone=(self), camera=(self), geolocation=()\n"
            "  Strict-Transport-Security: max-age=15552000\n" % csp)
    f.write("/index.html\n  Cache-Control: no-cache\n/sw.js\n  Cache-Control: no-cache\n/config.js\n  Cache-Control: no-cache\n")
with open(os.path.join(out, "_redirects"), "w", encoding="utf-8") as f:
    f.write("/*  /index.html  200\n")   # любой адрес открывает приложение (не будет «Page not found»)
with open(os.path.join(out, "netlify.toml"), "w", encoding="utf-8") as f:
    f.write('[build]\n  publish = "."\n')
print("Готово: %s\nВАЖНО: на Netlify загружайте саму папку netlify-site (index.html должен лежать прямо в ней, а не во вложенной папке).\nСервер: %s\nНа сервере добавьте ALLOWED_ORIGINS=https://ВАШ-САЙТ.netlify.app" % (out, srv))
