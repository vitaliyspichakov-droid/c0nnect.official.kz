"use strict";
// Сервер C0nnect: раздаёт страницу и хранит данные (замена облака Claude).
// Данные лежат в файле data.json рядом с сервером.
/* Настройки из файла settings.env рядом с server.js (строки ИМЯ=значение, # — комментарий). Переменные, заданные в консоли, сильнее файла. */
const SETTINGS_PATH = require("path").join(__dirname, "settings.env");
let SETTINGS_FOUND = false;
try {
  require("fs").readFileSync(SETTINGS_PATH, "utf8").split(/\r?\n/).forEach((ln) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(ln); if (!m || ln.trim()[0] === "#") return;
    let v = m[2]; if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  });
  SETTINGS_FOUND = true;
} catch (e) { /* файла нет — это нормально */ }
const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const push = require("./push");                    // уведомления, когда приложение закрыто
const rtc = require("./rtc");                      // вход через WebRTC (TURN), включается RTC=1 и установленным пакетом werift
const { modCheck } = require("./moderation");
const mail = require("./mail");                 // письма на почту, если пользователь указал её // фильтр мата и объявлений о продаже

const PORT = Number(process.env.PORT) || 3000;
// Данные лежат НЕ в папке программы, а в домашней папке пользователя (C0nnect-data), чтобы при распаковке новой версии аккаунты не терялись.
// Старые установки: если data.json лежит рядом с server.js, а в C0nnect-data его ещё нет, он копируется туда один раз.
function pickDataFile() {
  if (process.env.DATA_FILE) return process.env.DATA_FILE;
  const legacy = path.join(__dirname, "data.json");
  try {
    const dir = path.join(require("os").homedir(), "C0nnect-data"), f = path.join(dir, "data.json");
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(f) && fs.existsSync(legacy)) {
      fs.copyFileSync(legacy, f);
      const lb = path.join(__dirname, "blobs"); if (fs.existsSync(lb)) fs.cpSync(lb, path.join(dir, "blobs"), { recursive: true });
      console.log("Старые данные перенесены из", legacy, "в", f);
    }
    fs.accessSync(dir, fs.constants.W_OK);
    return f;
  } catch (e) { return legacy; }
}
const DATA_FILE = pickDataFile();
const PUBLIC = path.join(__dirname, "public");
// техобслуживание: включается из панели /admin (нужен ADMIN_PASSWORD в настройках), хранится в MAINT_FILE
const MAINT_FILE = process.env.MAINT_FILE || path.join(__dirname, "maint.json");
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
// короткий пароль админа небезопасен: панель управления отключаем, пока пароль не станет длиннее 12 символов
if (ADMIN_PASSWORD && ADMIN_PASSWORD.length < 12) { console.warn("ВНИМАНИЕ: ADMIN_PASSWORD короче 12 символов, панель управления отключена. Задайте более длинный пароль."); ADMIN_PASSWORD = ""; }
let MAINT = { on: false, msg: "" };
try { const j = JSON.parse(fs.readFileSync(MAINT_FILE, "utf8")); MAINT = { on: !!j.on, msg: String(j.msg || "").slice(0, 200) }; } catch (e) {}
const adminSess = new Map(), adminTry = new Map();
const MAX_MSG = 9 * 1024 * 1024;                              // нужен для фото и файлов (блобы); обычные документы ограничены MAX_DOC
const BLOB_DIR = path.join(path.dirname(DATA_FILE), "blobs"); // голосовые сообщения лежат отдельными файлами
try { fs.mkdirSync(BLOB_DIR, { recursive: true }); } catch (e) { /* ignore */ }
/* ---------- шифрование данных на диске (AES-256-GCM) ----------
   data.json, резервные копии и файлы в blobs/ лежат в зашифрованном виде. Ключ берётся из переменной C0NNECT_KEY (любая фраза)
   или из файла data.key рядом с данными (создаётся сам). Старые открытые файлы читаются и при следующем сохранении шифруются.
   ATREST=0 выключает шифрование (читать зашифрованное сервер всё равно умеет). */
const AT_MAGIC = Buffer.from("C0ENC1\n");
const ATREST = process.env.ATREST !== "0";
const KEY_FILE = path.join(path.dirname(DATA_FILE), "data.key");
let AT_KEY = null;
let warnedKeyFile = false;
function atKey() {
  if (AT_KEY) return AT_KEY;
  if (process.env.C0NNECT_KEY) { AT_KEY = crypto.scryptSync(String(process.env.C0NNECT_KEY), "c0nnect-at-rest-v1", 32); return AT_KEY; }
  try { const k = fs.readFileSync(KEY_FILE); if (k.length === 32) { if (!warnedKeyFile) { warnedKeyFile = true; console.warn("ВНИМАНИЕ: ключ шифрования data.key лежит рядом с данными. Для защиты от кражи диска задайте переменную C0NNECT_KEY и держите data.key отдельно."); } return (AT_KEY = k); } } catch (e) { /* создадим */ }
  if (fs.existsSync(DATA_FILE) && !fs.existsSync(KEY_FILE)) {
    try { if (fs.readFileSync(DATA_FILE).subarray(0, AT_MAGIC.length).equals(AT_MAGIC)) throw new Error("Данные зашифрованы, а ключа нет: положите data.key на место или задайте C0NNECT_KEY."); } catch (e) { if (/зашифрованы/.test(e.message)) throw e; }
  }
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  AT_KEY = crypto.randomBytes(32); fs.writeFileSync(KEY_FILE, AT_KEY, { mode: 0o600 });
  console.log("Создан ключ шифрования данных:", KEY_FILE, "(сохраните его отдельно от папки с данными)");
  return AT_KEY;
}
function sealBuf(buf) {
  if (!ATREST) return buf;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", atKey(), iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([AT_MAGIC, iv, c.getAuthTag(), ct]);
}
function openBuf(buf) {
  if (!buf.subarray(0, AT_MAGIC.length).equals(AT_MAGIC)) return buf;                 // старый открытый файл
  const iv = buf.subarray(AT_MAGIC.length, AT_MAGIC.length + 12), tag = buf.subarray(AT_MAGIC.length + 12, AT_MAGIC.length + 28);
  const d = crypto.createDecipheriv("aes-256-gcm", atKey(), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(AT_MAGIC.length + 28)), d.final()]);
}
if (ATREST) {                                                                          // один раз зашифровать уже лежащие открытые файлы голосовых и фото
  try { fs.readdirSync(BLOB_DIR).forEach((f) => { const fp = path.join(BLOB_DIR, f); try { const b = fs.readFileSync(fp); if (!b.subarray(0, AT_MAGIC.length).equals(AT_MAGIC)) fs.writeFileSync(fp, sealBuf(b)); } catch (e) {} }); } catch (e) {}
}
// Правила чата на стороне сервера: запись с матом или объявлением о продаже не сохраняется.
function violates(p, data, old) {
  if (/^(chats|rooms)\/[^/]+\/from\/[^/]+$/.test(p)) {
    const seen = new Set(((old && old.msgs) || []).map((x) => x && x.id));
    const oldTx = new Map(((old && old.msgs) || []).map((x) => [x && x.id, x && x.text]));
    return Array.isArray(data.msgs) && data.msgs.some((x) => x && typeof x.text === "string" && (!seen.has(x.id) || oldTx.get(x.id) !== x.text) && !!modCheck(x.text));
  }
  if (/^inbox\/[^/]+\/chats\/[^/]+$/.test(p)) return typeof data.last === "string" && !!modCheck(data.last);
  if (/^logins\/[^/]+$/.test(p)) return !!modCheck(p.slice(7));
  if (/^mail\/[^/]+$/.test(p) && data != null && !(typeof data.m === "string" && mail.EMAIL_OK.test(data.m))) return true;   // удаление (data пустой) разрешено   // почта для уведомлений: только корректный адрес
  if (/^profiles\/[^/]+$/.test(p) && data.photo !== undefined && data.photo !== "" && !(typeof data.photo === "string" && data.photo.length <= 60000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(data.photo))) return true;
  if (/^profiles\/[^/]+$/.test(p) && data.st !== undefined && !(typeof data.st === "string" && data.st.length <= 60 && !modCheck(data.st))) return true;   // свой статус
  if (/^(profiles|rooms)\/[^/]+$/.test(p)) return typeof data.name === "string" && !!modCheck(data.name);
  return false;
}
const MAX_BLOBS = Number(process.env.MAX_BLOBS) || 20000;
const MAX_BLOB_BYTES = (Number(process.env.MAX_BLOB_MB) || 3000) * 1024 * 1024;
let blobCount = 0, blobBytes = 0; try { fs.readdirSync(BLOB_DIR).forEach((f) => { blobCount++; try { blobBytes += fs.statSync(path.join(BLOB_DIR, f)).size; } catch (e) {} }); } catch (e) {}
const BLOB_RE = /^blobs\/([A-Za-z0-9_-]{6,40})$/;

// HTTPS нужен для микрофона на телефонах: положите cert/key.pem и cert/cert.pem или задайте HTTPS_KEY и HTTPS_CERT.
let tls = null;
try {
  tls = {
    key: fs.readFileSync(process.env.HTTPS_KEY || path.join(__dirname, "cert", "key.pem")),
    cert: fs.readFileSync(process.env.HTTPS_CERT || path.join(__dirname, "cert", "cert.pem"))
  };
} catch (e) { /* без HTTPS */ }
const SCHEME = tls ? "https" : "http";
// Второй, автоматический HTTPS-адрес для телефонов и других устройств: браузеры включают шифрование (и вход) только на localhost или по HTTPS.
// Сертификат создаётся один раз через openssl (самоподписанный: браузер покажет предупреждение, его нужно один раз принять). Отключить: AUTOHTTPS=0.
let tls2 = null; const HTTPS_PORT = Number(process.env.HTTPS_PORT) || (Number(process.env.PORT) || 3000) + 1;
if (!tls && process.env.AUTOHTTPS !== "0") {
  try {
    const cdir = path.join(path.dirname(DATA_FILE), "cert"), kf = path.join(cdir, "key.pem"), cf = path.join(cdir, "cert.pem"), lf = path.join(cdir, "ips.txt");
    const ips = []; const nets0 = os.networkInterfaces();
    Object.keys(nets0).forEach((n) => (nets0[n] || []).forEach((a) => { if (a.family === "IPv4" && !a.internal) ips.push(a.address); }));
    const want = ips.sort().join(",");
    let have = ""; try { have = fs.readFileSync(lf, "utf8"); } catch (e) {}
    if (!fs.existsSync(kf) || !fs.existsSync(cf) || have !== want) {
      fs.mkdirSync(cdir, { recursive: true });
      const san = ["DNS:localhost", "IP:127.0.0.1"].concat(ips.map((i) => "IP:" + i)).join(",");
      require("child_process").execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", kf, "-out", cf, "-days", "825", "-subj", "/CN=C0nnect", "-addext", "subjectAltName=" + san], { stdio: "ignore", timeout: 20000 });
      fs.writeFileSync(lf, want);
    }
    tls2 = { key: fs.readFileSync(kf), cert: fs.readFileSync(cf) };
  } catch (e) { console.log("Автоматический HTTPS не создан (нужна утилита openssl):", e.message.split("\n")[0]); }
}

/* ---------- резервные копии ---------- */
// Копия data.json и голосовых лежит в папке backups/ рядом с данными: при запуске и затем каждые 12 часов, хранятся последние 14.
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(DATA_FILE), "backups");
function backupNow(label) {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-") + (label ? "_" + label : "");
    const dir = path.join(BACKUP_DIR, stamp); fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(DATA_FILE, path.join(dir, "data.json"));
    if (fs.existsSync(BLOB_DIR)) fs.cpSync(BLOB_DIR, path.join(dir, "blobs"), { recursive: true });
    const all = fs.readdirSync(BACKUP_DIR).sort();
    all.slice(0, Math.max(0, all.length - 14)).forEach((d) => fs.rmSync(path.join(BACKUP_DIR, d), { recursive: true, force: true }));
    console.log("Резервная копия:", dir);
  } catch (e) { console.error("Резервная копия не удалась:", e.message); }
}
/* Зашифрованные архивы (по желанию): BACKUP_PASS=пароль включает их. Дальше по желанию:
   BACKUP_HOURS (раз в сколько часов, по умолчанию 12), BACKUP_KEEP (сколько хранить, 14),
   BACKUP_COPY_DIR (вторая папка: флешка, синхронизируемый диск), BACKUP_PUT_URL (WebDAV/Nextcloud/любой HTTP PUT, можно с {name}), BACKUP_PUT_AUTH (заголовок Authorization). */
const BK = require("./backup");
const BK_PASS = process.env.BACKUP_PASS || "", BK_HOURS = Math.max(1, Number(process.env.BACKUP_HOURS) || 12), BK_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP) || 14);
let bkBusy = false;
async function archiveNow(label) {
  if (!BK_PASS || bkBusy) return;
  bkBusy = true;
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); flushSync(); if (!fs.existsSync(DATA_FILE)) { bkBusy = false; return; }
    const dir = path.join(BACKUP_DIR, "archives"); fs.mkdirSync(dir, { recursive: true });
    const name = "c0nnect-" + new Date().toISOString().replace(/[:.]/g, "-") + (label ? "_" + label : "") + ".c0bk", file = path.join(dir, name);
    const files = [{ name: "data.json", path: DATA_FILE }];
    if (fs.existsSync(KEY_FILE)) files.push({ name: "data.key", path: KEY_FILE });
    if (fs.existsSync(BLOB_DIR)) fs.readdirSync(BLOB_DIR).forEach((f) => { const fp = path.join(BLOB_DIR, f); if (/^[A-Za-z0-9._-]{1,200}$/.test(f) && fs.statSync(fp).isFile()) files.push({ name: "blobs/" + f, path: fp }); });
    await BK.makeArchive(files, BK_PASS, file);
    const n = await BK.verifyArchive(file, BK_PASS);                                  // убеждаемся, что архив реально открывается
    const done = ["локально"];
    if (process.env.BACKUP_COPY_DIR) { fs.mkdirSync(process.env.BACKUP_COPY_DIR, { recursive: true }); fs.copyFileSync(file, path.join(process.env.BACKUP_COPY_DIR, name)); done.push("вторая папка"); }
    if (process.env.BACKUP_PUT_URL) { await BK.uploadPut(process.env.BACKUP_PUT_URL, file, process.env.BACKUP_PUT_AUTH); done.push("удалённо"); }
    fs.readdirSync(dir).filter((f) => f.endsWith(".c0bk")).sort().slice(0, -BK_KEEP).forEach((f) => fs.rmSync(path.join(dir, f), { force: true }));
    console.log("Архив копии:", name, "(" + n + " файлов, проверен; " + done.join(", ") + ")");
  } catch (e) { console.error("Архив копии не удался:", e.message); }
  bkBusy = false;
}
if (process.env.BACKUP !== "0") { backupNow("start"); setTimeout(() => archiveNow("start"), 5000); }
if (process.env.BACKUP !== "0") setInterval(() => { flushSync(); backupNow(""); archiveNow(""); }, Math.min(BK_HOURS, 24 * 7) * 3600 * 1000);
if (process.env.BACKUP !== "0" && !BK_PASS) console.log("Подсказка: задайте BACKUP_PASS, чтобы копии шли зашифрованным архивом, который можно хранить вне сервера (см. README).");

/* ---------- хранилище ---------- */
const store = new Map();
function loadFrom(f) { const raw = JSON.parse(openBuf(fs.readFileSync(f)).toString("utf8")); Object.keys(raw).forEach((k) => store.set(k, raw[k])); }
if (!fs.existsSync(DATA_FILE)) {
  console.log("Файл данных не найден (" + DATA_FILE + ") — первый запуск. Если здесь раньше были аккаунты, сервер запущен из другой папки или данные не сохранялись на диске!");
} else {
  try { loadFrom(DATA_FILE); console.log("Загружено документов:", store.size, "из", DATA_FILE); }
  catch (e) {
    // повреждённый файл не затираем: откладываем в сторону и поднимаем последнюю резервную копию
    console.error("ОШИБКА: файл данных повреждён:", e.message);
    store.clear();
    try { fs.renameSync(DATA_FILE, DATA_FILE + ".corrupt-" + Date.now()); } catch (e2) {}
    try {
      const bs = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).sort().reverse() : [];
      for (const d of bs) { const f = path.join(BACKUP_DIR, d, "data.json"); try { store.clear(); loadFrom(f); console.error("Данные восстановлены из копии:", d, "(документов: " + store.size + ")"); break; } catch (e3) { store.clear(); } }
    } catch (e4) {}
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const obj = {};
    store.forEach((v, k) => { obj[k] = v; });
    const tmp = DATA_FILE + ".tmp";
    fs.writeFile(tmp, sealBuf(Buffer.from(JSON.stringify(obj))), (err) => {
      if (err) return console.error("Не удалось сохранить данные:", err.message);
      fs.rename(tmp, DATA_FILE, (e2) => { if (e2) console.error("Не удалось сохранить данные:", e2.message); });
    });
  }, 300);
}
function flushSync() {
  try {
    const obj = {};
    store.forEach((v, k) => { obj[k] = v; });
    fs.writeFileSync(DATA_FILE, sealBuf(Buffer.from(JSON.stringify(obj))));
  } catch (e) { /* ignore */ }
}
process.on("SIGINT", () => { flushSync(); process.exit(0); });
process.on("SIGTERM", () => { flushSync(); process.exit(0); });

const SEC_LOG = path.join(path.dirname(DATA_FILE), "security.log");
try { if (fs.statSync(SEC_LOG).size > 5 * 1024 * 1024) fs.renameSync(SEC_LOG, SEC_LOG + ".1"); } catch (e) {}
const secThrottle = new Map();
let secLines = 0;
function logSec(ev, pid, ip) {
  const line = new Date().toISOString() + " SEC " + ev + " id=" + pid + " ip=" + ip;
  const k = ev + "|" + ip, n = Date.now(); if (secThrottle.get(k) > n - 1000) return; secThrottle.set(k, n);
  if (secThrottle.size > 5000) secThrottle.clear();
  console.log(line);
  fs.appendFile(SEC_LOG, line + "\n", () => {});
  if (++secLines % 200 === 0) fs.stat(SEC_LOG, (e, st) => { if (!e && st.size > 5 * 1024 * 1024) fs.rename(SEC_LOG, SEC_LOG + ".1", () => {}); });   // журнал не растёт бесконечно: храним до 5 МБ + прошлый файл
}
function pepper() {
  let r = store.get("sys/pepper");
  if (!r || typeof r.k !== "string") { r = { k: crypto.randomBytes(32).toString("hex") }; store.set("sys/pepper", r); scheduleSave(); }
  return r.k;
}

/* ---------- push-уведомления (без текста: сообщения зашифрованы, сервер их не видит) ---------- */
const PUSH_CONTACT = process.env.PUSH_CONTACT || "mailto:admin@example.com";   // укажите свою почту: её требуют некоторые push-службы
const pushLast = new Map();
function vapidKeys() {
  let r = store.get("sys/vapid");
  if (!r || typeof r.priv !== "string") { r = push.newKeys(); store.set("sys/vapid", r); scheduleSave(); }
  return r;
}
const epHash = (ep) => sha(ep);
function pushDrop(id, ep) {
  const rec = store.get("sys/push/" + id);
  if (rec && Array.isArray(rec.eps)) { rec.eps = rec.eps.filter((x) => x !== ep); if (rec.eps.length) store.set("sys/push/" + id, rec); else store.delete("sys/push/" + id); }
  const ix = store.get("sys/pushep/" + epHash(ep)); if (ix && ix.id === id) store.delete("sys/pushep/" + epHash(ep));
  scheduleSave();
}
function pushTo(id, tag) {
  const rec = store.get("sys/push/" + id);
  if (!rec || !Array.isArray(rec.eps) || !rec.eps.length) return;
  const now = Date.now(), k = id + tag, last = pushLast.get(k) || 0;
  if (now - last < 4000) return;                                                 // не чаще раза в 4 секунды от одного отправителя
  pushLast.set(k, now); if (pushLast.size > 20000) pushLast.clear();
  const keys = vapidKeys();
  rec.eps.slice().forEach((ep) => push.send(keys, PUSH_CONTACT, ep, (code) => { if (code === 404 || code === 410) pushDrop(id, ep); }));
}
// пришло ли новое сообщение: последний id массива msgs раньше не встречался
function newMsg(before, after) {
  const a = after && Array.isArray(after.msgs) ? after.msgs : [], last = a[a.length - 1];
  if (!last || typeof last.id !== "string") return false;
  const b = before && Array.isArray(before.msgs) ? before.msgs : [];
  return !b.some((m) => m && m.id === last.id);
}
function pushHook(ws, p, before, after) {
  try {
    const s = p.split("/");
    if (s[0] === "chats" && s.length === 4 && s[2] === "from" && ws.ids.has(s[3])) {
      if (!newMsg(before, after)) return;
      const o = s[1].split("_").find((x) => x !== s[3]); if (o && o.length === 8) pushTo(o, "m" + s[3]);
    } else if (s[0] === "rooms" && s.length === 4 && s[2] === "from" && ws.ids.has(s[3])) {
      if (!newMsg(before, after)) return;
      colSnap("rooms/" + s[1] + "/members").docs.forEach((d) => { if (d.id !== s[3]) pushTo(d.id, "r" + s[1]); });
    } else if (s[0] === "signals" && s.length === 4 && s[2] === "items" && after && after.type === "offer" && ws.ids.has(after.from) && after.from !== s[1]) {
      pushTo(s[1], "c" + after.from);
    }
  } catch (e) {}
}
const REGMAIL_PER_IP = Number(process.env.REGMAIL_PER_IP) > 0 ? Number(process.env.REGMAIL_PER_IP) : 10;
const mailRate = new Map();
const authFails = new Map(), idFails = new Map(), AUTH_MAX = 8, AUTH_WINDOW = 10 * 60 * 1000, ID_MAX = 60, ID_WINDOW = 3600 * 1000;
const PATH_RE = /^[A-Za-z0-9_-]{1,64}(\/[A-Za-z0-9_-]{1,64}){0,7}$/;
const segs = (p) => p.split("/").length;
const isDoc = (p) => PATH_RE.test(p) && segs(p) % 2 === 0;
const isCol = (p) => PATH_RE.test(p) && segs(p) % 2 === 1;
const parent = (p) => p.slice(0, p.lastIndexOf("/"));
const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v);

function docSnap(p) { return { exists: store.has(p), data: store.has(p) ? store.get(p) : null }; }
function colSnap(p) {
  const n = segs(p) + 1, docs = [];
  store.forEach((v, k) => {
    if (k.startsWith(p + "/") && segs(k) === n) docs.push({ id: k.slice(k.lastIndexOf("/") + 1), data: v });
  });
  return { docs };
}

/* ---------- подписки ---------- */
const subs = new Set();
const arenas = new Map(); // игровой канал -> множество сокетов (без записи на диск)
function arenaLeave(ws) { if (ws.arena) { const set = arenas.get(ws.arena); if (set) { set.delete(ws); if (!set.size) arenas.delete(ws.arena); } ws.arena = null; } }
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function notify(p) {
  const par = parent(p);
  subs.forEach((s) => {
    if (s.kind === "doc" && s.path === p) send(s.ws, { sid: s.sid, snap: docSnap(p) });
    else if (s.kind === "col" && s.path === par) send(s.ws, { sid: s.sid, snap: colSnap(par) });
  });
}

/* ---------- защита: сессии, права, лимиты ---------- */
const HOST = process.env.HOST || "0.0.0.0";                 // для туннеля Cloudflare задайте HOST=127.0.0.1
const STRICT = process.env.STRICT !== "0";                  // 1: аккаунты без пароля тоже закрыты (см. README)
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const SESSION_TTL = 90 * 24 * 3600 * 1000;   // продлевается при каждом входе в приложение
const MAX_DOC = 400 * 1024, MAX_DOCS = 500000, MAX_CONN_IP = 30, OPS_PER_SEC = 50;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && a.length > 0 && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const kdf = (h, salt) => crypto.scryptSync(h, Buffer.from(salt, "hex"), 32).toString("hex");
const kdfA = (h, salt) => new Promise((res, rej) => crypto.scrypt(h, Buffer.from(salt, "hex"), 32, (e, k) => (e ? rej(e) : res(k.toString("hex")))));   // не блокирует сервер, в отличие от scryptSync
const hex64 = (v) => (typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : "");
// запись auth/<ID>: hash и rh хранятся как scrypt от клиентского хеша с отдельной солью (старые записи без соли читаются как есть)
function verifyField(rec, f, saltF, client) {
  if (!rec || !rec[f] || !client) return false;
  return rec[saltF] ? same(String(rec[f]), kdf(client, rec[saltF])) : same(String(rec[f]), client);
}
async function verifyFieldA(rec, f, saltF, client) {
  if (!rec || !rec[f] || !client) return false;
  return rec[saltF] ? same(String(rec[f]), await kdfA(client, rec[saltF])) : same(String(rec[f]), client);
}
async function mkRecA(old, hash, rh) {
  const r = { hash: "", salt: "", rh: (old && old.rh) || "", rs: (old && old.rs) || "", at: Date.now(), ct: old ? (old.ct || 0) : Date.now() };
  r.salt = crypto.randomBytes(16).toString("hex"); r.hash = await kdfA(hash, r.salt);
  if (rh) { r.rs = crypto.randomBytes(16).toString("hex"); r.rh = await kdfA(rh, r.rs); }
  return r;
}
function mkRec(old, hash, rh) {
  const r = { hash: "", salt: "", rh: (old && old.rh) || "", rs: (old && old.rs) || "", at: Date.now(), ct: old ? (old.ct || 0) : Date.now() };
  r.salt = crypto.randomBytes(16).toString("hex"); r.hash = kdf(hash, r.salt);
  if (rh) { r.rs = crypto.randomBytes(16).toString("hex"); r.rh = kdf(rh, r.rs); }
  return r;
}
// TRUST_PROXY=1 ставится только за своим прокси (Fly.io и т.п.): тогда берём адрес клиента из заголовков прокси.
// Без него заголовки можно подделать, поэтому по умолчанию учитывается только сам сокет.
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || "");
const wsIp = (req) => {
  if (TRUST_PROXY) {
    const fc = req.headers["fly-client-ip"]; if (fc) return String(fc).slice(0, 64);
    const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim(); if (xf) return xf.slice(0, 64);
  }
  const r = req.socket.remoteAddress || "";
  return /^(::1|127\.|::ffff:127\.)/.test(r) && req.headers["cf-connecting-ip"] ? String(req.headers["cf-connecting-ip"]) : r;
};
const connPerIp = new Map();

const maskIp = (ip) => { const v = String(ip || "").replace(/^::ffff:/, ""); if (/^\d+\.\d+\.\d+\.\d+$/.test(v)) return v.split(".").slice(0, 2).join(".") + ".*.*"; return v ? v.split(":").slice(0, 2).join(":") + ":*" : ""; };
const revokedSh = new Map();                                                    // отозванные входы (sha токена → до какого времени помнить)
// Список устройств и блокировка доступны только устройству, с которого создан аккаунт.
// Для аккаунтов, созданных до этого правила, владелец — устройство самого первого входа.
function isDevOwner(pid, cur) {
  const o = store.get("owner/" + pid);
  if (o) return (o.dev || null) === (cur.dev || null);
  const first = Array.from(store.keys()).filter((k) => k.indexOf("sess/") === 0 && store.get(k) && store.get(k).id === pid)
    .sort((a, b) => (store.get(a).at || 0) - (store.get(b).at || 0))[0];
  return !!first && (store.get(first).dev || null) === (cur.dev || null);
}
// ---- Двухфакторная защита (TOTP, RFC 6238: SHA-1, 6 цифр, шаг 30 с) ----
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32enc(buf) { let bits = 0, val = 0, out = ""; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(val << (5 - bits)) & 31]; return out; }
function b32dec(str) { let bits = 0, val = 0; const out = []; for (const c of String(str).toUpperCase()) { const i = B32.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
function totpAt(key, c) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(c)); const h = crypto.createHmac("sha1", key).update(b).digest(); const o = h[h.length - 1] & 15; const v = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]; return String(v % 1000000).padStart(6, "0"); }
// возвращает номер шага, на котором код подошёл, или -1; окно ±1 шаг; уже использованные шаги не принимаются
function totpCheck(secretB32, code, last) {
  const key = b32dec(secretB32), c0 = Math.floor(Date.now() / 30000);
  for (let c = c0 - 1; c <= c0 + 1; c++) { if (c <= (last || 0)) continue; if (safeEq(totpAt(key, c), code)) return c; }
  return -1;
}
// журнал входов: последние 30 событий (время, вид, короткий id устройства); видит только владелец
function logJ(pid, kind, ws) {
  const a = store.get("journal/" + pid) || [];
  a.push({ t: Date.now(), k: kind, d: ws && ws.dev ? String(ws.dev).slice(0, 8) : "" });
  store.set("journal/" + pid, a.slice(-30)); scheduleSave();
}
// ---- Защита от спама: 1-е и 2-е нарушение — предупреждение, 3-е — блокировка отправки на сутки ----
// Пороги можно менять переменными окружения: SPAM_WARN (сколько предупреждений до бана), SPAM_BAN_HOURS, SPAM_PER_MIN (сообщений в минуту), SPAM_NEW_PER_HOUR (новых знакомств в час)
const envNum = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
// Бан адреса атакующего: после IP_BAN_FAILS неудачных входов с одного адреса за час адрес отключается на IP_BAN_HOURS часов.
const ipBan = new Map(), ipFails = new Map(), IP_BAN_MAX = envNum("IP_BAN_FAILS", 30), IP_BAN_MS = envNum("IP_BAN_HOURS", 24) * 3600000;
function ipBanned(ip) { const u = ipBan.get(ip); if (!u) return false; if (Date.now() > u) { ipBan.delete(ip); return false; } return true; }
function ipFailed(ip) {
  const n = Date.now(), g = ipFails.get(ip) || { n: 0, t: n };
  if (n - g.t > 3600000) { g.n = 0; g.t = n; }
  g.n++; ipFails.set(ip, g);
  if (g.n >= IP_BAN_MAX) {
    ipBan.set(ip, n + IP_BAN_MS); ipFails.delete(ip); logSec("ip_ban", "-", ip);
    wss.clients.forEach((c) => { if (c.ip === ip) c.terminate(); });
  }
}
const SPAM_WARN = envNum("SPAM_WARN", 2), SPAM_BAN_MS = envNum("SPAM_BAN_HOURS", 24) * 3600000, SPAM_DECAY_MS = 24 * 3600000;
const SPAM_PER_MIN = envNum("SPAM_PER_MIN", 90), SPAM_NEW_PER_HOUR = envNum("SPAM_NEW_PER_HOUR", 8);
function spamState(pid) { const s = store.get("spam/" + pid); return s && Date.now() - s.last < SPAM_DECAY_MS ? s : { n: 0, last: 0, until: 0 }; }
function spamBanned(pid) { const s = store.get("spam/" + pid); return !!(s && s.until > Date.now()); }
function spamStrike(pid) {
  const s = spamState(pid);
  if (Date.now() - s.last < 10000) return;                                       // один всплеск из нескольких попыток считается одним нарушением
  s.n += 1; s.last = Date.now();
  if (s.n > SPAM_WARN) s.until = Date.now() + SPAM_BAN_MS;
  store.set("spam/" + pid, s); scheduleSave();
  const info = s.n > SPAM_WARN
    ? { alert: "spam", ban: true, until: s.until }
    : { alert: "spam", ban: false, left: SPAM_WARN + 1 - s.n };
  wss.clients.forEach((c) => { if (c.ids && c.ids.has(pid)) send(c, info); });
}
// предупреждение владельцу о подборе пароля: письмо на почту и сообщение в открытых сеансах
function bruteAlert(pid, n, ip) {
  const at = new Date().toISOString();
  mailTo(pid, "C0nnect: неудачные попытки входа", "Кто-то несколько раз ввёл неверный пароль от вашего аккаунта.\n\nНеудачных попыток: " + n + "\nАдрес: " + maskIp(ip) + "\nВремя: " + at + "\n\nЕсли это были не вы, смените пароль в настройках.");
  wss.clients.forEach((c) => { if (c.ids && c.ids.has(pid)) send(c, { alert: "brute", n: n }); });
}
function grant(ws, pid) {
  ws.ids.add(pid);
  const token = crypto.randomBytes(32).toString("hex"); ws.sh = sha(token);
  const mine = Array.from(store.keys()).filter((k) => k.startsWith("sess/") && store.get(k) && store.get(k).id === pid)      // не больше 12 входов на аккаунт: самые старые закрываются
    .sort((a, b) => store.get(a).exp - store.get(b).exp);
  while (mine.length >= 12) store.delete(mine.shift());
  const sameDev = ws.dev && mine.some((k) => store.get(k).dev === ws.dev);
  const hadOthers = mine.length > 0;
  store.set("sess/" + sha(token), { id: pid, exp: Date.now() + SESSION_TTL, at: Date.now(), last: Date.now(), ua: ws.ua || "", ip: ws.ip || "", dev: ws.dev || null });
  scheduleSave();
  if (hadOthers && ws.dev && !sameDev) {          // новое устройство в аккаунте: предупреждаем уже подключённые сеансы
    const info = { alert: "newdev", at: Date.now(), ua: String(ws.ua || "").slice(0, 80), ip: maskIp(ws.ip) };
    wss.clients.forEach((c) => { if (c !== ws && c.ids && c.ids.has(pid)) send(c, info); });
    mailTo(pid, "C0nnect: вход с нового устройства", "В ваш аккаунт C0nnect вошли с нового устройства.\n\nУстройство: " + info.ua + "\nIP: " + info.ip + "\nВремя: " + new Date(info.at).toISOString() + "\n\nЕсли это были не вы, откройте приложение и выйдите со всех устройств.");
  }
  return token;
}
function mailTo(pid, subject, text) {                                // письмо на почту аккаунта, если она указана
  const r = store.get("mail/" + pid);
  if (r && typeof r.m === "string") mail.send(r.m, subject, text, () => {});
}
function revokeAll(pid, keepWs) {
  let n = 0;
  Array.from(store.keys()).forEach((k) => { if (k.startsWith("sess/") && store.get(k) && store.get(k).id === pid) { store.delete(k); n++; } });
  wss.clients.forEach((c) => { if (c !== keepWs && c.ids && c.ids.has(pid)) c.terminate(); });
  if (n) scheduleSave();
}
function cleanSessions() {
  const now = Date.now(); let n = 0;
  Array.from(store.keys()).forEach((k) => { if (k.startsWith("sess/")) { const v = store.get(k); if (!v || v.exp < now) { store.delete(k); n++; } } });
  if (n) scheduleSave();
}
// Аккаунт без записи auth/<ID> считается «старым»: им можно управлять без пароля, как раньше (в режиме STRICT нельзя).
const canAct = (ws, id) => ws.ids.has(id) || (!STRICT && !store.has("auth/" + id));
const dmKey = (a, b) => [a, b].sort().join("_");
/* Защита от перебора кодов комнат и от спама. Чтение комнаты только после входа; по несуществующему коду можно «промахнуться» не больше 20 раз в минуту с одного адреса. */
const roomMiss = new Map(), xRate = new Map();
function roomRead(ws, code, sub) {
  if (!ws.ids || !ws.ids.size) return false;
  if (store.has("rooms/" + code)) return true;
  const now = Date.now(), q = (roomMiss.get(ws.ip) || []).filter((t) => now - t < 60000); q.push(now); roomMiss.set(ws.ip, q);
  if (roomMiss.size > 5000) roomMiss.clear();
  if (q.length === 21) logSec("room-probe", Array.from(ws.ids)[0] || "-", ws.ip);
  return !sub && q.length <= 20;
}

// ====== Защита от Sybil-атак (массовых фейковых аккаунтов) ======
// 1) Проверка работой (PoW): новый аккаунт создаётся, только если клиент подобрал nonce с нужным числом нулевых бит SHA-256. Сложность растёт,
//    когда с одного адреса за сутки создают много аккаунтов или когда по всему серверу всплеск регистраций.
// 2) REG_CODE: если задан, нужен код приглашения. MAX_USERS: потолок числа аккаунтов.
// 3) «Молодые» аккаунты (младше YOUNG_HOURS, по умолчанию 24 ч) под ограничениями: мало новых комнат, мало новых знакомств, меньше сообщений в минуту.
const REG_CODE = String(process.env.REG_CODE || "");
const MAX_USERS = Math.max(0, parseInt(process.env.MAX_USERS || "0", 10) || 0);
const POW_BASE = Math.min(22, Math.max(0, parseInt(process.env.POW_BITS || "16", 10) || 0));
const YOUNG_MS = Math.max(0, parseFloat(process.env.YOUNG_HOURS || "24") || 0) * 3600000;
const regLog = [], ipReg = new Map(), powUsed = new Map();
let userCnt = { n: 0, t: 0 };
function countUsers() { if (Date.now() - userCnt.t > 30000) { let n = 0; for (const k of store.keys()) if (k.startsWith("auth/")) n++; userCnt = { n, t: Date.now() }; } return userCnt.n; }
function powBits(ip) {
  const now = Date.now(); while (regLog.length && now - regLog[0] > 3600000) regLog.shift();
  const mine = (ipReg.get(ip) || []).filter((t) => now - t < 86400000);
  return Math.min(24, POW_BASE + Math.min(4, mine.length) + Math.min(3, Math.floor(Math.log2(1 + regLog.length / 30))));   // +1 бит за каждый следующий аккаунт с адреса за сутки, + за всплеск
}
function powSig(body) { return crypto.createHmac("sha256", pepper()).update("pow:" + body).digest("hex").slice(0, 32); }
function powIssue(pid, ip) { const body = Date.now().toString(36) + "." + crypto.randomBytes(8).toString("hex") + "." + powBits(ip) + "." + pid; return { c: body + "." + powSig(body), d: powBits(ip) }; }
function zeroBits(buf) { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; }
function powCheck(c, nonce, pid) {
  if (typeof c !== "string" || c.length > 120 || typeof nonce !== "string" || !/^[0-9a-z]{1,16}$/.test(nonce)) return false;
  const pr = c.split("."); if (pr.length !== 5 || pr[3] !== pid) return false;
  const body = pr.slice(0, 4).join("."), sg = Buffer.from(pr[4]), ex = Buffer.from(powSig(body));
  if (sg.length !== ex.length || !crypto.timingSafeEqual(sg, ex)) return false;
  const age = Date.now() - parseInt(pr[0], 36), bits = parseInt(pr[2], 10);
  if (!(age >= 0 && age <= 600000) || !(bits >= 0 && bits <= 24) || powUsed.has(c)) return false;
  if (zeroBits(crypto.createHash("sha256").update(c + ":" + nonce).digest()) < bits) return false;
  powUsed.set(c, Date.now() + 700000); if (powUsed.size > 5000) { const n = Date.now(); for (const [k, v] of powUsed) if (v < n) powUsed.delete(k); }
  return true;
}
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function young(id) { const r = YOUNG_MS > 0 && store.get("auth/" + id); return !!(r && r.ct && Date.now() - r.ct < YOUNG_MS); }
const msgCap = (id) => (young(id) ? 40 : 120);

// ====== Превью ссылок (по умолчанию ВЫКЛЮЧЕНО: включается переменной LINK_PREVIEW=1) ======
// Сервер сам скачивает страницу и достаёт заголовок и описание. Защита от SSRF: только https:443, без логина в адресе и IP-адресов, имя резолвится
// и проверяется (частные и служебные диапазоны запрещены), соединение идёт на проверенный IP, редиректы (до 3) проверяются заново, размер до 256 КБ.
const LINK_PREVIEW = process.env.LINK_PREVIEW === "1";
const dnsP = require("dns").promises, netM = require("net"), lpCache = new Map();
function privIp(ip) {
  ip = String(ip).toLowerCase(); const m4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m4) ip = m4[1];
  if (netM.isIPv4(ip)) { const [a, b] = ip.split(".").map(Number); return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)); }
  if (netM.isIPv6(ip)) return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip) || /^2001:db8/.test(ip);
  return true;
}
const unesc = (t) => String(t).replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => { e = e.toLowerCase(); if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">"; if (e === "quot") return '"'; if (e === "apos") return "'"; if (e === "nbsp") return " "; const c = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return c > 31 && c < 0x110000 && !(c >= 0xd800 && c <= 0xdfff) ? String.fromCodePoint(c) : ""; });
const clean = (t, n) => unesc(t).replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
async function lpFetch(u, hops) {
  let url; try { url = new URL(u); } catch (e) { return null; }
  if (hops > 3 || url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || netM.isIP(url.hostname.replace(/^\[|\]$/g, "")) || !url.hostname.includes(".")) return null;
  let addrs; try { addrs = await dnsP.lookup(url.hostname, { all: true }); } catch (e) { return null; }
  if (!addrs.length || addrs.some((a) => privIp(a.address))) return null;
  const pin = addrs[0];
  return new Promise((res) => {
    let done = false; const fin = (v) => { if (!done) { done = true; res(v); } };
    const req = https.request({ host: url.hostname, port: 443, path: url.pathname + url.search, method: "GET", servername: url.hostname, timeout: 5000,
      lookup: (h, o, cb) => (o && o.all ? cb(null, [{ address: pin.address, family: pin.family }]) : cb(null, pin.address, pin.family)),
      headers: { "user-agent": "C0nnectLinkPreview/1.0", accept: "text/html", "accept-language": "ru,en;q=0.8" } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); let nx; try { nx = new URL(r.headers.location, url).href; } catch (e) { return fin(null); } return lpFetch(nx, hops + 1).then(fin); }
      if (r.statusCode !== 200 || !/^text\/html/i.test(String(r.headers["content-type"] || ""))) { r.resume(); return fin(null); }
      const chunks = []; let n = 0;
      r.on("data", (d) => { n += d.length; chunks.push(d); if (n > 262144) { r.destroy(); } });
      const end = () => {
        const html = Buffer.concat(chunks).toString("utf8").slice(0, 262144), meta = (k) => { const m = html.match(new RegExp("<meta[^>]+(?:property|name)=[\"']" + k + "[\"'][^>]*>", "i")); if (!m) return ""; const c = m[0].match(/content=("([^"]*)"|'([^']*)')/i); return c ? (c[2] !== undefined ? c[2] : c[3]) : ""; };
        const tt = (html.match(/<title[^>]*>([\s\S]{0,400}?)<\/title>/i) || [])[1] || "";
        const title = clean(meta("og:title") || tt, 120), desc = clean(meta("og:description") || meta("description"), 200);
        fin(title || desc ? { t: title, d: desc, h: url.hostname.replace(/^www\./, "") } : null);
      };
      r.on("end", end); r.on("close", end); r.on("error", () => fin(null));
    });
    req.on("timeout", () => { req.destroy(); fin(null); }); req.on("error", () => fin(null)); req.end();
    setTimeout(() => { req.destroy(); fin(null); }, 8000);
  });
}
function xLimit(key, max, ms) {                                                  // не больше max записей за ms миллисекунд на ключ
  const now = Date.now(), q = (xRate.get(key) || []).filter((t) => now - t < ms); q.push(now); xRate.set(key, q);
  if (xRate.size > 20000) xRate.clear();
  return q.length <= max;
}

// Форма документа с сообщениями: только {msgs: [...]}, не больше 300 штук, у каждой id, время и текст разумного размера.
function okMsgs(d) {
  if (!d || typeof d !== "object" || Array.isArray(d) || Object.keys(d).some((k) => k !== "msgs") || !Array.isArray(d.msgs) || d.msgs.length > 300) return false;
  return d.msgs.every((m) => m && typeof m === "object" && !Array.isArray(m) && typeof m.id === "string" && m.id.length >= 1 && m.id.length <= 40 && typeof m.t === "number" && isFinite(m.t) &&
    typeof m.text === "string" && m.text.length <= 4000 && JSON.stringify(m).length <= 12000);
}
const xBytes = new Map();
function byteLimit(key, n, max, ms) {                                            // не больше max байт за ms миллисекунд на ключ
  const now = Date.now(), q = (xBytes.get(key) || []).filter((e) => now - e[0] < ms); q.push([now, n]); xBytes.set(key, q);
  if (xBytes.size > 20000) xBytes.clear();
  return q.reduce((a, e) => a + e[1], 0) <= max;
}
// Единая проверка прав. Всё, что не разрешено явно, запрещено.
function pvWho(ws, room) {                                                      // участник комнаты, от чьего имени идёт запись (забаненных нет)
  const rd = store.get("rooms/" + room);
  return Array.from(ws.ids).find((id) => store.has("rooms/" + room + "/members/" + id) && !(rd && rd.ban && rd.ban[id])) || null;
}
function isPvPath(p) { const s = p.split("/"); return s.length === 4 && s[0] === "rooms" && s[2] === "pv"; }
// голоса в опросах: документ rooms/<комната>/pv/<случайный id> = {m: id сообщения, v: вариант или битовая маска, -1 = снять голос}.
// Имени в документе нет, поэтому участники не видят, кто за что голосовал. Служебный индекс pvix/... (владельцу сервера и участникам не читается)
// держит один голос на пользователя и опрос: при смене голоса старый документ удаляется.
function pvWrite(ws, p, data) {
  const s = p.split("/"), room = s[1], docId = s[3], who = pvWho(ws, room);
  if (!who) return { err: "forbidden" };
  const ixk = "pvix/" + room + "/" + who + "/" + data.m, old = store.get(ixk), paths = [];
  if (data.v === -1) {
    if (old) { store.delete("rooms/" + room + "/pv/" + old); store.delete(ixk); paths.push("rooms/" + room + "/pv/" + old); }
    return { paths };
  }
  if (store.has(p) && old !== docId) return { err: "forbidden" };               // чужой или занятый id
  if (old && old !== docId) { store.delete("rooms/" + room + "/pv/" + old); paths.push("rooms/" + room + "/pv/" + old); }
  store.set(p, { m: data.m, v: data.v }); store.set(ixk, docId); paths.push(p);
  return { paths };
}

function allowed(ws, op, p, data) {
  const s = p.split("/"), w = op === "set" || op === "update" || op === "delete";
  if (w && s[0] === "chats" && Array.from(ws.ids).some(spamBanned)) return false;   // заблокированные за спам не отправляют
  switch (s[0]) {
    case "profiles":
      if (s.length !== 2) return false;
      if (!w) return ws.ids.size > 0 || xLimit("pf:" + ws.ip, 60, 60000);       // до входа профиль читает только восстановление на новом устройстве: не чаще 60 раз в минуту с адреса
      return (op !== "delete" && canAct(ws, s[1]));
    case "keys":                                                               // зашифрованная копия закрытого ключа: только владелец
      return s.length === 2 && op !== "delete" && canAct(ws, s[1]);
    case "mail":                                                               // почта для уведомлений: записывается только после подтверждения кодом (mailconfirm); клиент может лишь удалить
      return s.length === 2 && (op === "get" || op === "delete") && canAct(ws, s[1]);
    case "logins": {
      if (s.length !== 2 || !/^([a-z0-9_]{3,20}|[0-9a-f]{64})$/.test(s[1])) return false;      // логин (старый) или SHA-256 от почты
      if (!w) return ws.ids.size > 0 || xLimit("lg:" + ws.ip, 30, 60000);       // вход с нового устройства читает логин до входа: не чаще 30 раз в минуту с адреса
      if (op !== "set" || !data || typeof data.id !== "string" || !/^[A-Za-z0-9]{8}$/.test(data.id) || !canAct(ws, data.id)) return false;
      const cur = store.get(p); return !cur || cur.id === data.id;                // логин занять можно только один раз
    }
    case "sync": {                                                              // зашифрованные списки (контакты, блокировки…): только владелец, только шифртекст
      if (s.length !== 2 || !/^[A-Za-z0-9]{8}$/.test(s[1]) || !canAct(ws, s[1])) return false;
      if (!w) return true;
      if (op !== "set" || !data) return false;
      const ks = Object.keys(data);
      return ks.every((k) => k === "iv" || k === "c" || k === "t") && typeof data.iv === "string" && data.iv.length <= 32 && typeof data.c === "string" && data.c.length <= 300000 && (data.t === undefined || typeof data.t === "number");
    }
    case "presence":                                                           // «в сети»: читать может любой вошедший, писать только владелец и только метку времени
      if (s.length !== 2 || !/^[A-Za-z0-9]{8}$/.test(s[1])) return false;
      if (!w) return ws.ids.size > 0;                                           // «в сети» видно только вошедшим
      return op === "set" && !!data && typeof data.t === "number" && isFinite(data.t) && Object.keys(data).length === 1 && canAct(ws, s[1]);
    case "inbox": {
      if (s.length === 3 && s[2] === "chats") return !w && canAct(ws, s[1]);       // подписка на свой список чатов
      if (s.length !== 4 || s[2] !== "chats") return false;
      if (canAct(ws, s[1])) return true;
      // собеседник может положить в чужой inbox только «входящую» запись про самого себя, и не чаще 90 раз в минуту
      const f = data && data.from;
      if (!(op === "set" && typeof f === "string" && data.peer === f && s[3] === dmKey(f, s[1]) && canAct(ws, f))) return false;
      if (spamBanned(f)) return false;
      if (!xLimit("inbox:" + f + ">" + s[1], SPAM_PER_MIN, 60000)) { spamStrike(f); return false; }          // слишком много сообщений подряд
      if (!(store.has(p) || !young(f) || xLimit("fc:" + f, SPAM_NEW_PER_HOUR, 3600000))) { spamStrike(f); return false; }   // молодой аккаунт: не больше 8 новых знакомств в час
      return true;
    }
    case "rt": {                                                                // «прочитано» и «печатает…»: читают оба участника, пишет только владелец записи
      if (s.length !== 4 || s[2] !== "from") return false;
      const parts = s[1].split("_"); if (parts.length !== 2) return false;
      if (!w) return canAct(ws, parts[0]) || canAct(ws, parts[1]);
      if (op !== "set" || !data || parts.indexOf(s[3]) < 0 || !canAct(ws, s[3])) return false;
      const ks = Object.keys(data);
      if (!ks.every((k) => k === "r" || k === "y" || k === "x" || k === "p")) return false;
      if (data.p !== undefined && data.p !== null) {                             // закреплённое сообщение: только id и автор, текст не хранится
        const q = data.p; if (typeof q !== "object" || Array.isArray(q)) return false;
        const qk = Object.keys(q); if (!qk.every((k) => k === "id" || k === "f" || k === "t")) return false;
        if (typeof q.id !== "string" || q.id.length > 40 || typeof q.f !== "string" || q.f.length > 20 || typeof q.t !== "number") return false;
      }
      if (!["r", "y"].every((k) => data[k] === undefined || (typeof data[k] === "number" && isFinite(data[k])))) return false;
      if (data.x !== undefined) {                                                // реакции: {id сообщения: эмодзи}, не больше 100 штук
        const x = data.x; if (!x || typeof x !== "object" || Array.isArray(x)) return false;
        const xk = Object.keys(x); if (xk.length > 100) return false;
        if (!xk.every((k) => k.length <= 40 && typeof x[k] === "string" && x[k].length <= 12)) return false;
      }
      return true;
    }
    case "chats": {
      if (s.length !== 4 || s[2] !== "from") return false;
      const parts = s[1].split("_"); if (parts.length !== 2) return false;
      if (!w) return canAct(ws, parts[0]) || canAct(ws, parts[1]);
      if (!(parts.indexOf(s[3]) >= 0 && canAct(ws, s[3]))) return false;
      return op === "delete" || (okMsgs(data) && xLimit("msgw:" + s[3], msgCap(s[3]), 60000));       // не больше 120 записей в минуту на аккаунт (40 для молодого)
    }
    case "rooms": {
      if (s.length === 2) {                                                       // код комнаты и есть доступ к ней
        if (!w) return roomRead(ws, s[1], false);
        const cur = store.get(p);
        const okDoc = (d) => {                                                      // поля комнаты: имя, владелец, списки исключённых и скрытых сообщений, закреп
          if (!d || typeof d !== "object") return false;
          if (!Object.keys(d).every((k) => ["name", "owner", "createdAt", "ban", "hide", "pin"].includes(k))) return false;
          if (d.name !== undefined && (typeof d.name !== "string" || d.name.length > 80)) return false;
          for (const k of ["ban", "hide"]) if (d[k] !== undefined) { const m = d[k]; if (!m || typeof m !== "object" || Array.isArray(m) || Object.keys(m).length > 200 || !Object.keys(m).every((i) => i.length <= 40 && m[i] === 1)) return false; }
          if (d.pin !== undefined && d.pin !== null) { const q = d.pin; if (typeof q !== "object" || Array.isArray(q) || !Object.keys(q).every((k) => k === "id" || k === "f" || k === "t") || typeof q.id !== "string" || q.id.length > 40 || typeof q.f !== "string" || q.f.length > 20 || typeof q.t !== "number") return false; }
          return true;
        };
        if (!cur) return op === "set" && !!data && typeof data.owner === "string" && canAct(ws, data.owner) && okDoc(data) && (young(data.owner) ? xLimit("roomy:" + data.owner, 2, 86400000) : xLimit("room:" + data.owner, 10, 3600000));   // не больше 10 новых комнат в час (2 в сутки для молодого)
        if (op === "update" || op === "set") { if (!okDoc(data) || (data.owner !== undefined && data.owner !== cur.owner)) return false; }   // владельца сменить нельзя
        return typeof cur.owner === "string" && canAct(ws, cur.owner);
      }
      if (s.length === 3 && (s[2] === "from" || s[2] === "members" || s[2] === "rx" || s[2] === "pv")) return !w && roomRead(ws, s[1], true);
      if (s.length !== 4) return false;
      if (!w) return (s[2] === "from" || s[2] === "members" || s[2] === "rx" || s[2] === "pv") && roomRead(ws, s[1], true);
      if (s[2] === "pv") {                                                       // голос в опросе: только set, только участник, без имени в данных
        if (op !== "set" || !pvWho(ws, s[1]) || !data || typeof data !== "object" || Array.isArray(data)) return false;
        if (Object.keys(data).some((k) => k !== "m" && k !== "v")) return false;
        if (typeof data.m !== "string" || data.m.length > 40 || !Number.isInteger(data.v) || data.v < -1 || data.v > 63) return false;
        return xLimit("pv:" + pvWho(ws, s[1]), 120, 60000);
      }
      if (s[2] === "members") {
        const rd = store.get("rooms/" + s[1]);
        if (canAct(ws, s[3])) {
          if (op === "delete") return true;
          if (rd && rd.ban && typeof rd.ban === "object" && rd.ban[s[3]]) return false;
          if (!store.has(p)) {                                                       // новый участник: не больше 60 вступлений в час на аккаунт и 1000 участников в комнате
            if (!xLimit("join:" + s[3], young(s[3]) ? 10 : 60, 3600000)) return false;
            const pre = "rooms/" + s[1] + "/members/"; let n = 0; for (const k of store.keys()) if (k.startsWith(pre) && ++n >= 1000) return false;
          }
          return true;
        }   // исключённый не может вернуться, но может выйти
        return op === "delete" && !!rd && typeof rd.owner === "string" && canAct(ws, rd.owner);                         // владелец может исключить участника
      }
      if (s[2] === "rx") {                                                          // реакции участника в комнате: {x: {id сообщения: эмодзи}}
        if (!(canAct(ws, s[3]) && store.has("rooms/" + s[1] + "/members/" + s[3]))) return false;
        if (op === "delete") return true;
        if (!data || typeof data !== "object" || Object.keys(data).some((k) => k !== "x" && k !== "v" && k !== "r") || (data.x === undefined && data.v === undefined && data.r === undefined)) return false;
        if (data.r !== undefined && !(Number.isInteger(data.r) && data.r >= 0 && data.r <= Date.now() + 86400000)) return false;   // «прочитано до»: время последнего прочитанного сообщения
        if (data.x !== undefined) {
          const x = data.x; if (!x || typeof x !== "object" || Array.isArray(x)) return false;
          const xk = Object.keys(x); if (!(xk.length <= 100 && xk.every((k) => k.length <= 40 && typeof x[k] === "string" && x[k].length <= 12))) return false;
        }
        if (data.v !== undefined) {                                                 // голоса в опросах: {id сообщения: номер варианта 0..9}
          const v = data.v; if (!v || typeof v !== "object" || Array.isArray(v)) return false;
          const vk = Object.keys(v); if (!(vk.length <= 50 && vk.every((k) => k.length <= 40 && Number.isInteger(v[k]) && v[k] >= 0 && v[k] <= 63))) return false;
        }
        return true;
      }
      return s[2] === "from" && canAct(ws, s[3]) && store.has("rooms/" + s[1] + "/members/" + s[3]) && (op === "delete" || (okMsgs(data) && xLimit("msgw:" + s[3], msgCap(s[3]), 60000)));
    }
    case "signals": {
      if (s.length === 3 && s[2] === "items") return !w && canAct(ws, s[1]);
      if (s.length !== 4 || s[2] !== "items") return false;
      if (op === "set") return !!data && typeof data.from === "string" && canAct(ws, data.from) && xLimit("sig:" + data.from + ">" + s[1], 300, 60000);   // позвонить можно любому, но только от своего имени и не чаще 300 сигналов в минуту
      return canAct(ws, s[1]);
    }
    default:
      return false;                                                                // auth, sess и всё неизвестное
  }
}

/* ---------- WebSocket ---------- */
const server = tls ? https.createServer(tls, serveStatic) : http.createServer(serveStatic);
const server2 = tls2 ? https.createServer(tls2, serveStatic) : null;
const wss = new WebSocketServer({
  noServer: true, maxPayload: MAX_MSG,
  verifyClient: (info) => {
    if (ipBanned(wsIp(info.req))) return false;
    const o = info.origin;
    if (o === "null") { if (ALLOWED_ORIGINS.indexOf("null") < 0) return false; }                 // страница, открытая файлом с компьютера: разрешается только если в ALLOWED_ORIGINS есть null
    else if (o) { try { const u = new URL(o); if (u.host !== info.req.headers.host && ALLOWED_ORIGINS.indexOf(u.origin) < 0) return false; } catch (e) { return false; } }
    return (connPerIp.get(wsIp(info.req)) || 0) < MAX_CONN_IP;
  }
});

[server, server2].forEach((sv) => { if (!sv) return; sv.on("upgrade", (req, socket, head) => {
  let p = ""; try { p = new URL(req.url, "http://x").pathname; } catch (e) {}
  if (p !== "/ws") { socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (w) => wss.emit("connection", w, req));
}); });


wss.on("connection", (ws, req) => {
  if (MAINT.on) send(ws, { t: "maint", on: true, msg: MAINT.msg });
  ws.ua = String(req.headers["user-agent"] || "").slice(0, 160); ws.cid = crypto.randomBytes(8).toString("hex"); ws.isAlive = true; ws.ids = new Set(); ws.ip = wsIp(req); ws.opsT = Date.now(); ws.opsN = 0; ws.rdN = 0; ws.badResume = 0;
  connPerIp.set(ws.ip, (connPerIp.get(ws.ip) || 0) + 1);
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("close", () => {
    arenaLeave(ws); subs.forEach((s) => { if (s.ws === ws) subs.delete(s); });
    const n = (connPerIp.get(ws.ip) || 1) - 1; if (n > 0) connPerIp.set(ws.ip, n); else connPerIp.delete(ws.ip);
  });
  ws.on("error", () => {});
  ws.on("message", (buf) => {
    if (buf.length > 1048576 && !/"path":"blobs\//.test(buf.slice(0, 300).toString())) return ws.terminate();   // крупные кадры нужны только блобам
    let m;
    try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    const reply = (extra) => { if (m.id !== undefined) send(ws, Object.assign({ id: m.id, ok: true }, extra)); };
    const fail = (msg) => { if (m.id !== undefined) send(ws, { id: m.id, ok: false, error: msg }); };
    if (MAINT.on && m.op !== undefined) return fail("maintenance");
    if (m.op === "join") {
      const key = typeof m.key === "string" && /^[a-z0-9]{6,40}$/i.test(m.key) ? m.key : "";
      arenaLeave(ws);
      if (key) { let set = arenas.get(key); if (!set) arenas.set(key, (set = new Set())); if (set.size < 2) { set.add(ws); ws.arena = key; } }
      return;
    }
    if (m.op === "leave") return arenaLeave(ws);
    if (m.op === "relay") {
      if (!ws.arena || !m.data || typeof m.data !== "object" || Array.isArray(m.data)) return;
      const now = Date.now(); ws.rl = ws.rl || { t: now, n: 0 };
      if (now - ws.rl.t > 1000) { ws.rl.t = now; ws.rl.n = 0; }
      if (++ws.rl.n > 90) return;
      const out = JSON.stringify({ rel: m.data }); if (out.length > 400) return;
      const set = arenas.get(ws.arena); if (set) set.forEach((o) => { if (o !== ws && o.readyState === 1) o.send(out); });
      return;
    }
    // ограничение частоты команд на одно соединение
    { const now = Date.now(), rd = m.op === "get" || m.op === "sub" || m.op === "unsub"; if (now - ws.opsT > 1000) { ws.opsT = now; ws.opsN = 0; ws.rdN = 0; } if (rd ? ++ws.rdN > 400 : ++ws.opsN > OPS_PER_SEC) return fail("rate_limited"); }   // чтения и подписки считаются отдельно: при переподключении их много

    if (m.op === "resume") {
      const rec = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!rec && typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) && (revokedSh.get(sha(m.token)) || 0) > Date.now()) return fail("revoked");   // вход завершён с другого устройства: не входим заново сами
      if (!rec || rec.exp < Date.now()) { if (++ws.badResume > 20) return ws.terminate(); return fail("expired"); }
      if (rec.exp - Date.now() < SESSION_TTL * 0.8) { rec.exp = Date.now() + SESSION_TTL; scheduleSave(); }
      if (!rec.last || Date.now() - rec.last > 600000) { rec.last = Date.now(); rec.ua = ws.ua || rec.ua || ""; rec.ip = ws.ip || rec.ip || ""; if (!rec.at) rec.at = rec.last; scheduleSave(); }
      ws.sh = sha(m.token); ws.ids.add(rec.id); return reply({ pid: rec.id });
    }
    if (m.op === "regmail" || m.op === "regconfirm") {                             // подтверждение почты при регистрации (сессии ещё нет)
      const em = typeof m.mail === "string" ? m.mail.trim().toLowerCase() : "";
      if (!mail.EMAIL_OK.test(em)) return fail("bad_mail");
      const pk = "regpend/" + sha("e|" + em);
      if (m.op === "regmail") {
        if (!xLimit("regmail-ip:" + ws.ip, REGMAIL_PER_IP, 3600000)) return fail("rate");   // с одного адреса не больше 10 кодов в час (REGMAIL_PER_IP)
        if (!xLimit("regmail:" + em, 5, 3600000)) return fail("rate");            // на одну почту не больше 5 кодов в час
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        store.set(pk, { h: sha("reg|" + em + "|" + code), exp: Date.now() + 600000, n: 0 }); scheduleSave();
        mail.send(em, "C0nnect: код подтверждения", "Ваш код подтверждения регистрации: " + code + "\n\nКод действует 10 минут. Если вы не создавали аккаунт, просто проигнорируйте письмо.", () => {});
        return reply({ sent: true });
      }
      const pend = store.get(pk);
      if (!pend || pend.exp < Date.now()) return fail("expired");
      if (pend.n >= 5) { store.delete(pk); scheduleSave(); return fail("too_many"); }
      const code = typeof m.code === "string" ? m.code.trim() : "";
      if (!/^[0-9]{6}$/.test(code) || sha("reg|" + em + "|" + code) !== pend.h) { pend.n++; store.set(pk, pend); scheduleSave(); return fail("bad_code"); }
      store.delete(pk);
      const rt = crypto.randomBytes(32).toString("hex");
      store.set("regtok/" + sha(rt), { m: em, exp: Date.now() + 900000 }); scheduleSave();
      return reply({ rt: rt });
    }
    if (m.op === "totpsetup" || m.op === "totpenable" || m.op === "totpdisable" || m.op === "journal") {
      const cur = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!cur || cur.exp < Date.now() || !ws.ids.has(cur.id)) return fail("forbidden");
      const pid = cur.id;
      if (m.op === "journal") return reply({ items: (store.get("journal/" + pid) || []).slice().reverse(), on: store.has("totp/" + pid) });
      if (m.op === "totpsetup") {
        if (store.has("totp/" + pid)) return fail("already_on");
        const sec = b32enc(crypto.randomBytes(20));
        store.set("totp-pend/" + pid, { s: sec, exp: Date.now() + 600000 }); scheduleSave();
        return reply({ secret: sec, uri: "otpauth://totp/C0nnect:" + pid + "?secret=" + sec + "&issuer=C0nnect" });
      }
      if (!xLimit("totp:" + pid, 20, 3600000)) return fail("rate_limited");
      const code = typeof m.code === "string" ? m.code.trim() : "";
      if (!/^[0-9]{6}$/.test(code)) return fail("bad_code");
      if (m.op === "totpenable") {
        const pend = store.get("totp-pend/" + pid);
        if (!pend || pend.exp < Date.now()) return fail("expired");
        const at = totpCheck(pend.s, code, 0);
        if (at < 0) return fail("bad_code");
        store.set("totp/" + pid, { s: pend.s, last: at }); store.delete("totp-pend/" + pid); logJ(pid, "2fa_on", ws); scheduleSave();
        return reply({ ok: true });
      }
      const t = store.get("totp/" + pid);                                            // totpdisable
      if (!t) return fail("not_on");
      const at = totpCheck(t.s, code, t.last);
      if (at < 0) return fail("bad_code");
      store.delete("totp/" + pid); logJ(pid, "2fa_off", ws); scheduleSave();
      return reply({ ok: true });
    }
    if (m.op === "mailset" || m.op === "mailconfirm") {                           // подтверждение почты кодом из письма
      const cur = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!cur || cur.exp < Date.now() || !ws.ids.has(cur.id)) return fail("forbidden");
      if (m.op === "mailset") {
        if (!xLimit("mailsend:" + cur.id, 5, 3600000)) return fail("rate");        // кодов не больше 5 в час
        const addr = typeof m.mail === "string" ? m.mail.trim().toLowerCase() : "";
        if (!mail.EMAIL_OK.test(addr)) return fail("bad_mail");
        const code = String(require("crypto").randomInt(0, 1000000)).padStart(6, "0");
        store.set("mailpend/" + cur.id, { m: addr, h: sha(cur.id + "|" + code), exp: Date.now() + 600000, n: 0 });
        scheduleSave();
        mail.send(addr, "C0nnect: код подтверждения", "Ваш код подтверждения: " + code + "\n\nКод действует 10 минут. Если вы не запрашивали код, просто проигнорируйте письмо.", () => {});
        return reply({ sent: true });
      }
      const pend = store.get("mailpend/" + cur.id);
      if (!pend || pend.exp < Date.now()) return fail("expired");
      if (pend.n >= 5) { store.delete("mailpend/" + cur.id); scheduleSave(); return fail("too_many"); }
      const code = typeof m.code === "string" ? m.code.trim() : "";
      if (!/^[0-9]{6}$/.test(code) || sha(cur.id + "|" + code) !== pend.h) { pend.n++; store.set("mailpend/" + cur.id, pend); scheduleSave(); return fail("bad_code"); }
      store.set("mail/" + cur.id, { m: pend.m }); store.delete("mailpend/" + cur.id); scheduleSave();
      return reply({ ok: true, m: pend.m });
    }
    if (m.op === "mailkey") {
      // ключ документа logins/<…> для почты: HMAC с секретом сервера, поэтому по открытому хешу почту не перебрать
      const em = typeof m.email === "string" ? m.email.trim().toLowerCase() : "";
      if (!em || em.length > 120 || !/^(?!.*\.\.)[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i.test(em)) return fail("bad_request");
      const nowM = Date.now(), q = (mailRate.get(ws.ip) || []).filter((t) => nowM - t < 60000);
      if (q.length >= 30) return fail("rate");
      q.push(nowM); mailRate.set(ws.ip, q); if (mailRate.size > 5000) mailRate.clear();
      return reply({ k: crypto.createHmac("sha256", pepper()).update("mail:" + em).digest("hex") });
    }
    if (m.op === "vapid") return reply({ k: vapidKeys().pub });
    if (m.op === "pushsub" || m.op === "pushoff") {
      const pid = typeof m.pid === "string" ? m.pid : "", ep = m.ep;
      if (!/^[A-Za-z0-9]{8}$/.test(pid) || !ws.ids.has(pid)) return fail("forbidden");
      if (!push.okEndpoint(ep)) return fail("bad_request");
      if (m.op === "pushoff") { pushDrop(pid, ep); return reply(); }
      const ix = store.get("sys/pushep/" + epHash(ep));
      if (ix && ix.id !== pid) pushDrop(ix.id, ep);                              // устройство переходит к другому аккаунту
      const rec = store.get("sys/push/" + pid) || { eps: [] };
      rec.eps = [ep].concat(rec.eps.filter((x) => x !== ep)).slice(0, 5);
      store.set("sys/push/" + pid, rec); store.set("sys/pushep/" + epHash(ep), { id: pid }); scheduleSave();
      return reply();
    }
    if (m.op === "logout") {
      const k = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? "sess/" + sha(m.token) : "";
      const rec = k && store.get(k);
      if (rec) { store.delete(k); ws.ids.delete(rec.id); scheduleSave(); }
      return reply();
    }
    if (m.op === "lpv") {                                                            // превью ссылки (только для вошедших, по запросу клиента, с лимитами)
      if (!LINK_PREVIEW) return fail("off");
      if (ws.ids.size === 0) return fail("forbidden");
      const u = typeof m.url === "string" && m.url.length <= 500 ? m.url : "";
      if (!u || !xLimit("lp:" + ws.ip, 30, 60000) || !xLimit("lpa:" + Array.from(ws.ids)[0], 120, 3600000)) return fail("rate_limited");
      const hit = lpCache.get(u); if (hit && hit.e > Date.now()) return reply({ p: hit.v });
      lpFetch(u, 0).then((v) => { if (lpCache.size > 500) lpCache.clear(); lpCache.set(u, { v, e: Date.now() + 3600000 }); reply({ p: v }); }).catch(() => fail("server_error"));
      return;
    }
    if (m.op === "powch") {                                                         // задание для проверки работой перед созданием аккаунта
      const pid = typeof m.pid === "string" && /^[A-Za-z0-9]{8}$/.test(m.pid) ? m.pid : "";
      if (!pid || !xLimit("pw:" + ws.ip, 30, 60000)) return fail("rate_limited");
      return reply(Object.assign(powIssue(pid, ws.ip), { code: !!REG_CODE, full: !!(MAX_USERS && countUsers() >= MAX_USERS), lp: LINK_PREVIEW }));
    }
    if (m.op === "delacc") {                                                        // удаление аккаунта: только устройство-создатель, с действующим сеансом
      const cur = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!cur || cur.exp < Date.now() || !ws.ids.has(cur.id)) return fail("forbidden");
      if (!isDevOwner(cur.id, cur)) return fail("forbidden");
      const pid = cur.id;
      Array.from(store.keys()).forEach((k) => {
        if (k === "auth/" + pid || k === "owner/" + pid || k.indexOf("devblk/" + pid + "/") === 0 || k.indexOf("pk/" + pid + "/") === 0) store.delete(k);
        else if (k.indexOf("sess/") === 0 && store.get(k) && store.get(k).id === pid) { revokedSh.set(k.slice(5), Date.now() + SESSION_TTL); store.delete(k); }
      });
      wss.clients.forEach((c) => { if (c !== ws && c.ids && c.ids.has(pid)) c.terminate(); });   // свое подключение оставляем, чтобы ответ дошел
      ws.ids.delete(pid);
      logSec("account-deleted", pid, ws.ip);
      scheduleSave();
      return reply({ deleted: true });
    }
    if (m.op === "devblock" || m.op === "devunblock") {                              // блокировка устройства: с него не войти, пока не разблокируют
      const cur = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!cur || cur.exp < Date.now() || !ws.ids.has(cur.id)) return fail("forbidden");
      if (!isDevOwner(cur.id, cur)) return fail("forbidden");                        // только создатель аккаунта
      const ch = "sess/" + sha(m.token);
      if (m.op === "devunblock") {
        if (!/^[0-9a-f]{8}$/.test(String(m.d || ""))) return fail("bad_request");
        const ks = Array.from(store.keys()).filter((k) => k.indexOf("devblk/" + cur.id + "/") === 0 && k.split("/")[2].slice(0, 8) === m.d);
        ks.forEach((k) => store.delete(k));
        if (ks.length) { scheduleSave(); logSec("devunblock", cur.id, ws.ip); }
        return reply({ n: ks.length });
      }
      const tgt = typeof m.h === "string" && /^[0-9a-f]{8}$/.test(m.h) ? Array.from(store.keys()).find((k) => k.indexOf("sess/") === 0 && k.slice(5, 13) === m.h && store.get(k) && store.get(k).id === cur.id) : null;
      if (!tgt || tgt === ch) return fail("forbidden");
      const dev = store.get(tgt).dev;
      if (!dev) return fail("bad_request");                                          // входы без id устройства не блокируются
      if (store.get(ch) && store.get(ch).dev === dev) return fail("forbidden");      // своё устройство не блокируем
      store.set("devblk/" + cur.id + "/" + dev, { at: Date.now() });
      let n = 0;
      Array.from(store.keys()).filter((k) => k.indexOf("sess/") === 0 && store.get(k) && store.get(k).id === cur.id && store.get(k).dev === dev).forEach((k) => {
        store.delete(k); n++; const hh = k.slice(5); revokedSh.set(hh, Date.now() + SESSION_TTL); wss.clients.forEach((c) => { if (c.sh === hh) c.terminate(); });
      });
      scheduleSave(); logSec("devblock", cur.id, ws.ip);
      return reply({ n });
    }
    if (m.op === "pkup" || m.op === "pkget" || m.op === "pkcount") {                // одноразовые публичные ключи (для будущей прямой секретности; клиент пока не использует)
      const cur = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!cur || cur.exp < Date.now() || !ws.ids.has(cur.id)) return fail("forbidden");
      if (!xLimit("pk:" + cur.id, 120, 60000)) return fail("rate");
      const PKV = /^[A-Za-z0-9+\/]{87}=$/;                                          // сырой ключ P-256 в base64 (как у клиента)
      const devPre = (pid, dev) => "pk/" + pid + "/" + dev + "/";
      if (m.op === "pkup") {
        if (!cur.dev) return fail("no_device");
        if (!Array.isArray(m.keys) || m.keys.length < 1 || m.keys.length > 50 || !m.keys.every((k) => typeof k === "string" && PKV.test(k))) return fail("bad_keys");
        const pre = devPre(cur.id, cur.dev);
        const have = Array.from(store.keys()).filter((k) => k.indexOf(pre) === 0).length;
        if (have + m.keys.length > 100) return fail("too_many");
        m.keys.forEach((k) => store.set(pre + crypto.randomBytes(8).toString("hex"), { k: k }));
        scheduleSave();
        return reply({ count: have + m.keys.length });
      }
      if (m.op === "pkcount") {
        if (!cur.dev) return fail("no_device");
        const pre = devPre(cur.id, cur.dev);
        return reply({ count: Array.from(store.keys()).filter((k) => k.indexOf(pre) === 0).length });
      }
      if (typeof m.peer !== "string" || !/^[A-Za-z0-9-]{4,40}$/.test(m.peer)) return fail("bad_peer");
      const pre = "pk/" + m.peer + "/";
      const hit = Array.from(store.keys()).find((k) => k.indexOf(pre) === 0);
      if (!hit) return reply({ k: null });                                           // ключей нет: вызывающий откатится на текущую схему
      const v = store.get(hit); store.delete(hit); scheduleSave();                  // одноразовый: выдан один раз
      return reply({ k: v.k, dev: hit.slice(pre.length).split("/")[0] });
    }
    if (m.op === "sessions" || m.op === "revoke") {                                  // список входов (устройств) и выход на других устройствах
      const cur = typeof m.token === "string" && /^[0-9a-f]{64}$/.test(m.token) ? store.get("sess/" + sha(m.token)) : null;
      if (!cur || cur.exp < Date.now() || !ws.ids.has(cur.id)) return fail("forbidden");
      const owner = isDevOwner(cur.id, cur);
      if (!owner && m.op === "revoke") return fail("forbidden");
      const ch = "sess/" + sha(m.token), mine = Array.from(store.keys()).filter((k) => k.startsWith("sess/") && store.get(k) && store.get(k).id === cur.id);
      if (m.op === "sessions" && !owner) return reply({ owner: false, list: [], blocked: [] });
      if (m.op === "sessions") return reply({ owner: true, list: mine.map((k) => { const v = store.get(k); return { h: k.slice(5, 13), ua: String(v.ua || "").slice(0, 160), ip: maskIp(v.ip), at: v.at || 0, last: v.last || 0, cur: k === ch, blockable: !!v.dev && v.dev !== (store.get(ch) || {}).dev }; }),
        blocked: Array.from(store.keys()).filter((k) => k.indexOf("devblk/" + cur.id + "/") === 0).map((k) => ({ d: k.split("/")[2].slice(0, 8), at: (store.get(k) || {}).at || 0 })) });
      let n = 0;
      mine.forEach((k) => {
        if (k === ch) return;
        if (m.all === true || (typeof m.h === "string" && /^[0-9a-f]{8}$/.test(m.h) && k.slice(5, 13) === m.h)) { store.delete(k); n++; const hh = k.slice(5); revokedSh.set(hh, Date.now() + SESSION_TTL); wss.clients.forEach((c) => { if (c.sh === hh) c.terminate(); }); }
      });
      if (n) { scheduleSave(); logSec("revoke", cur.id, ws.ip); }
      return reply({ n });
    }
    if (m.op === "login" || m.op === "setpw" || m.op === "reset" || m.op === "pwmail" || m.op === "totpoff") {
    (async () => {
      const pid = typeof m.pid === "string" && /^[A-Za-z0-9]{8}$/.test(m.pid) ? m.pid : "";
      if (!pid) return fail("bad_request");
      if (!xLimit("auth:" + ws.ip, 40, 60000)) { logSec("auth-rate", pid, ws.ip); return fail("rate_limited"); }          // пароли и регистрации: не больше 40 в минуту с одного адреса
      if (m.op === "setpw" && !store.has("auth/" + pid) && !xLimit("reg:" + ws.ip, 20, 3600000)) { logSec("reg-rate", pid, ws.ip); return fail("rate_limited"); }   // новых аккаунтов не больше 20 в час с адреса
      const fk = pid + "|" + ws.ip, ap = "auth/" + pid, rec = store.get(ap), now = Date.now();
      let f = authFails.get(fk); if (f && now - f.t > AUTH_WINDOW) { authFails.delete(fk); f = null; }
      let gi = idFails.get(pid); if (gi && now - gi.t > ID_WINDOW) { idFails.delete(pid); gi = null; }
      if ((f && f.n >= AUTH_MAX) || (gi && gi.n >= ID_MAX)) { logSec("locked", pid, ws.ip); return fail("locked"); }
      const bad = () => { ipFailed(ws.ip); const g = authFails.get(fk) || { n: 0, t: now }; g.n++; authFails.set(fk, g); const h = idFails.get(pid) || { n: 0, t: now }; h.n++; idFails.set(pid, h); logSec("bad_auth", pid, ws.ip); if (h.n === 5 || h.n === 30) bruteAlert(pid, h.n, ws.ip); };
      let regMail = null, regKey = null;
      if (m.op === "setpw" && !rec) {                                                // создание нового аккаунта: потолок, код приглашения, проверка работой
        if (MAX_USERS && countUsers() >= MAX_USERS) { logSec("reg-full", pid, ws.ip); return fail("full"); }
        if (REG_CODE && !safeEq(String(m.rc2 || "").slice(0, 80), REG_CODE)) { logSec("reg-code", pid, ws.ip); return fail("code"); }
        if (!powCheck(m.pc, m.pn, pid)) { logSec("reg-pow", pid, ws.ip); return fail("pow"); }
        const rtk = typeof m.mr === "string" && /^[0-9a-f]{64}$/.test(m.mr) ? "regtok/" + sha(m.mr) : null;
        const rtv = rtk ? store.get(rtk) : null;
        if (!rtv || rtv.exp < Date.now()) { logSec("reg-mail", pid, ws.ip); return fail("bad_reg"); }   // почта не подтверждена кодом
        regMail = rtv.m; regKey = rtk;
        const nw = Date.now(); regLog.push(nw); const il = (ipReg.get(ws.ip) || []).filter((t) => nw - t < 86400000); il.push(nw); ipReg.set(ws.ip, il); if (ipReg.size > 20000) ipReg.clear(); userCnt.t = 0;
      }
      ws.dev = typeof m.dev === "string" && /^[0-9a-f]{16}$/.test(m.dev) ? m.dev : null;
      if (m.op === "login") {
        if (!rec) return reply({ has: false, okp: true });
        const ok = await verifyFieldA(rec, "hash", "salt", hex64(m.hash));
        if (!ok && m.hash) bad(); else if (ok) authFails.delete(fk);
        if (ok && ws.dev && store.has("devblk/" + pid + "/" + ws.dev)) { logSec("blocked-dev", pid, ws.ip); return fail("blocked_device"); }
        if (ok && store.has("totp/" + pid)) {                                          // пароль верный, но нужен код из приложения
          const t = store.get("totp/" + pid), tc = typeof m.tc === "string" ? m.tc.trim() : "";
          if (!/^[0-9]{6}$/.test(tc)) return reply({ has: true, okp: false, need2fa: true });
          const at = totpCheck(t.s, tc, t.last);
          if (at < 0) { bad(); logJ(pid, "bad_2fa", ws); return fail("bad_totp"); }
          store.set("totp/" + pid, Object.assign({}, t, { last: at })); scheduleSave();
        }
        if (ok) logJ(pid, "login", ws); else if (m.hash) logJ(pid, "bad_pw", ws);
        return reply(ok ? { has: true, okp: true, token: grant(ws, pid) } : { has: true, okp: false });
      }
      if (m.op === "pwmail") {                                                       // код на почту для смены пароля (нужен старый пароль)
        if (!rec || !await verifyFieldA(rec, "hash", "salt", hex64(m.old))) { bad(); return fail("wrong"); }
        const mr = store.get("mail/" + pid); if (!mr || !mr.m) return fail("no_mail");
        if (!xLimit("pwmail:" + pid, 5, 3600000)) return fail("rate_limited");
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        store.set("pwpend/" + pid, { h: sha("pw|" + pid + "|" + code), exp: Date.now() + 600000, n: 0 }); scheduleSave();
        mail.send(mr.m, "C0nnect: код для смены пароля", "Ваш код для смены пароля: " + code + "\n\nКод действует 10 минут. Если вы не меняли пароль, немедленно смените его и проверьте журнал входов.", () => {});
        return reply({ sent: true });
      }
      if (m.op === "totpoff") {                                                      // отключение 2FA по коду восстановления (если телефон потерян)
        if (!rec || !rec.rh || !await verifyFieldA(rec, "rh", "rs", hex64(m.rhash))) { bad(); return fail("wrong"); }
        store.delete("totp/" + pid); logJ(pid, "2fa_off_recovery", ws); scheduleSave();
        return reply({ ok: true });
      }
      const nh = hex64(m.hash); if (!nh) return fail("bad_request");
      if (m.op === "reset") {
        const nrh = hex64(m.rh); if (!nrh) return fail("bad_request");
        if (!rec || !rec.rh || !await verifyFieldA(rec, "rh", "rs", hex64(m.rhash))) { bad(); return fail("wrong"); }
        const nr = await mkRecA(rec, nh, nrh); if (store.get(ap) !== rec) return fail("busy");
        store.set(ap, nr); authFails.delete(pid); revokeAll(pid, ws);
        const token = grant(ws, pid); scheduleSave(); return reply({ token });
      }
      if (rec && !await verifyFieldA(rec, "hash", "salt", hex64(m.old))) { if (m.old) bad(); return fail("wrong"); }
      const changed = !(rec && await verifyFieldA(rec, "hash", "salt", nh));
      if (rec && changed && store.get("mail/" + pid)) {                              // смена пароля только с кодом из письма
        const pend = store.get("pwpend/" + pid), mc = typeof m.mc === "string" ? m.mc.trim() : "";
        if (!pend || pend.exp < Date.now() || pend.n >= 5) return fail("mail_code");
        if (!/^[0-9]{6}$/.test(mc) || sha("pw|" + pid + "|" + mc) !== pend.h) { pend.n++; store.set("pwpend/" + pid, pend); scheduleSave(); return fail("bad_code"); }
        store.delete("pwpend/" + pid);
      }
      const nr2 = await mkRecA(rec, nh, hex64(m.rh)); if (store.get(ap) !== rec) return fail("busy");
      store.set(ap, nr2); authFails.delete(pid);
      if (!rec) { store.set("owner/" + pid, { dev: ws.dev || null, at: Date.now() }); if (regMail) { store.set("mail/" + pid, { m: regMail }); store.delete(regKey); } }   // создатель аккаунта: его устройство видит и меняет список устройств
      if (rec && changed) { revokeAll(pid, ws); logJ(pid, "pw_changed", ws); }
      const token = grant(ws, pid); scheduleSave(); return reply({ token });
    
    })().catch(() => fail("server_error"));
    return;
    }

    const p = m.path;
    if (typeof p !== "string" || !PATH_RE.test(p)) { if (m.op === "sub") return; return fail("bad_path"); }
    const bm = BLOB_RE.exec(p);
    if (bm && (m.op === "get" || m.op === "set" || m.op === "delete")) {
      const file = path.join(BLOB_DIR, bm[1] + ".json");
      const sid = Array.from(ws.ids)[0] || "", me = sid || ("c" + ws.cid);
      const unwrap = (j) => (j && typeof j === "object" && "__d" in j ? { o: j.__o || "", d: j.__d } : { o: "", d: j });
      if (m.op === "get") {
        return fs.readFile(file, (e, raw) => {
          if (e) return reply({ snap: { exists: false, data: null } });
          try { reply({ snap: { exists: true, data: unwrap(JSON.parse(openBuf(raw).toString("utf8"))).d } }); } catch (x) { fail("bad_data"); }
        });
      }
      if (STRICT && !sid) return fail("forbidden");
      const owned = (cb) => fs.readFile(file, (e, raw) => {
        if (e) return cb(true, false, 0);
        let o = "", n = raw.length; try { const t = openBuf(raw).toString("utf8"); n = Buffer.byteLength(t); o = unwrap(JSON.parse(t)).o; } catch (x) {}
        cb(!o || ws.ids.has(o) || o === "c" + ws.cid, true, n);
      });
      if (m.op === "set") {
        if (!isPlain(m.data) || JSON.stringify(m.data).length > 8000000) return fail("too_big");
        const nowT = Date.now(); ws.bl = ws.bl || { t: nowT, n: 0 };
        if (nowT - ws.bl.t > 60000) { ws.bl.t = nowT; ws.bl.n = 0; }
        if (++ws.bl.n > 12) return fail("rate_limited");
        if (!byteLimit("bb:" + me, JSON.stringify(m.data).length, 200 * 1024 * 1024, 3600000)) { logSec("quota-blobs", me, ws.ip); return fail("quota"); }   // файлов и голосовых не больше 200 МБ в час на аккаунт
        return owned((okOwn, exists, oldLen) => {
          if (!okOwn) return fail("forbidden");
          const body = JSON.stringify({ __o: me, __d: m.data }), len = Buffer.byteLength(body);
          if ((!exists && blobCount >= MAX_BLOBS) || blobBytes + len - oldLen > MAX_BLOB_BYTES) return fail("full");
          fs.writeFile(file, sealBuf(Buffer.from(body)), (e) => { if (e) return fail("write_failed"); if (!exists) blobCount++; blobBytes += len - oldLen; reply(); });
        });
      }
      return owned((okOwn, exists, oldLen) => {
        if (!okOwn) return fail("forbidden");
        if (!exists) return reply();
        fs.unlink(file, () => { blobCount = Math.max(0, blobCount - 1); blobBytes = Math.max(0, blobBytes - oldLen); reply(); });
      });
    }
    const isSub = m.op === "sub", op = isSub ? "get" : m.op;
    if (["get", "set", "update", "delete"].indexOf(op) < 0 && m.op !== "unsub") return fail("bad_request");
    if (m.op === "unsub") { subs.forEach((x) => { if (x.ws === ws && x.sid === m.sid) subs.delete(x); }); return; }
    if (!allowed(ws, op, p, isPlain(m.data) ? m.data : null)) { logSec("forbidden:" + op, Array.from(ws.ids)[0] || "-", ws.ip); if (isSub) return; return fail("forbidden"); }
    if ((op === "set" || op === "update")) {
      if (!isPlain(m.data)) return fail("bad_request");
      if (JSON.stringify(m.data).length > MAX_DOC) return fail("too_big");
      if (!store.has(p) && store.size >= MAX_DOCS) return fail("full");
      { const who = Array.from(ws.ids)[0] || "c" + ws.cid, len = JSON.stringify(m.data).length;      // квоты на аккаунт: новые документы и объём записи
        if (!store.has(p) && !xLimit(p.indexOf("signals/") === 0 ? "newsig:" + who : "newdoc:" + who, p.indexOf("signals/") === 0 ? 3000 : 60, 3600000)) { logSec("quota-docs", who, ws.ip); return fail("quota"); }
        if (!byteLimit("wb:" + who, len, 80 * 1024 * 1024, 600000)) { logSec("quota-bytes", who, ws.ip); return fail("quota"); } }
      if (isDoc(p) && violates(p, m.data, store.get(p))) return fail("blocked_content");
    }
    switch (m.op) {
      case "get":
        if (!isDoc(p)) return fail("bad_path");
        return reply({ snap: docSnap(p) });
      case "set":
        if (!isDoc(p)) return fail("bad_request");
        if (isPvPath(p)) { const pr = pvWrite(ws, p, m.data); if (pr.err) return fail(pr.err); scheduleSave(); reply(); return pr.paths.forEach((x) => notify(x)); }
        pushHook(ws, p, store.get(p), m.data); store.set(p, m.data); scheduleSave(); reply(); return notify(p);
      case "update":
        if (!isDoc(p)) return fail("bad_request");
        if (!store.has(p)) return fail("not_found");
        { const bf = store.get(p), mg = Object.assign({}, bf, m.data); pushHook(ws, p, bf, mg); store.set(p, mg); }
        scheduleSave(); reply(); return notify(p);
      case "delete":
        if (!isDoc(p)) return fail("bad_path");
        store.delete(p); scheduleSave(); reply(); return notify(p);
      case "sub": {
        const kind = m.kind === "col" ? "col" : "doc";
        if (kind === "doc" ? !isDoc(p) : !isCol(p)) return;
        let nsub = 0; subs.forEach((x) => { if (x.ws === ws) nsub++; }); if (nsub >= 400 && !Array.from(subs).some((x) => x.ws === ws && x.sid === m.sid)) { logSec("sub-cap", Array.from(ws.ids)[0] || "-", ws.ip); return; }   // не больше 400 подписок на соединение
        const sb = { ws, sid: m.sid, kind, path: p };
        subs.forEach((x) => { if (x.ws === ws && x.sid === m.sid) subs.delete(x); });
        subs.add(sb);
        return send(ws, { sid: sb.sid, snap: kind === "doc" ? docSnap(p) : colSnap(p) });
      }
    }
  });
});
setInterval(cleanSessions, 3600 * 1000); cleanSessions();
setInterval(() => { const n = Date.now(); authFails.forEach((v, k) => { if (n - v.t > AUTH_WINDOW) authFails.delete(k); }); idFails.forEach((v, k) => { if (n - v.t > ID_WINDOW) idFails.delete(k); }); }, 600000);

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false; ws.ping();
  });
}, 30000);

/* ---------- ICE/TURN для звонков ---------- */
// Звонки идут напрямую между устройствами. Если у собеседников мобильный интернет или строгий роутер, прямое соединение не получается
// и нужен TURN-сервер. Свой coturn подключается переменными TURN_URLS (turn:адрес:3478) и TURN_SECRET (см. coturn/).
const STUN = [{ urls: "stun:stun.l.google.com:19302" }];
let iceCache = { t: 0, v: STUN, ttl: 0 };
function httpJson(method, urlStr, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), lib = u.protocol === "http:" ? http : https;
    const data = body ? JSON.stringify(body) : null;
    const req = lib.request(u, { method, headers: Object.assign({ Accept: "application/json" }, data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}, headers) }, (r) => {
      let buf = ""; r.setEncoding("utf8"); r.on("data", (c) => { buf += c; if (buf.length > 100000) req.destroy(); });
      r.on("end", () => { if (r.statusCode < 200 || r.statusCode >= 300) return reject(new Error("HTTP " + r.statusCode)); try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.setTimeout(timeoutMs || 8000, () => req.destroy(new Error("timeout"))); req.on("error", reject);
    if (data) req.write(data); req.end();
  });
}
async function iceServers() {
  const now = Date.now();
  if (now - iceCache.t < iceCache.ttl) return iceCache.v;
  let extra = [];
  try {
    // собственный coturn (use-auth-secret): временные логин и пароль, подписанные TURN_SECRET
    if (process.env.TURN_URLS && process.env.TURN_SECRET) {
      const urls = process.env.TURN_URLS.split(",").map((x) => x.trim()).filter(Boolean);
      const user = Math.floor(now / 1000) + 24 * 3600 + ":c0nnect";
      extra = [{ urls, username: user, credential: crypto.createHmac("sha1", process.env.TURN_SECRET).update(user).digest("base64") }];
    }
  } catch (e) { console.error("TURN: не удалось получить данные:", e.message); }
  const ok = extra.filter((x) => x && (typeof x.urls === "string" || Array.isArray(x.urls)));
  // ICE_TURN_ONLY=1: звонки только через TURN (без STUN). Если TURN не получен, STUN остаётся, иначе звонки не заработают.
  const useStun = process.env.ICE_TURN_ONLY !== "1" || ok.length === 0;
  iceCache = { t: now, v: (useStun ? STUN : []).concat(ok), ttl: ok.length ? 6 * 3600 * 1000 : 60 * 1000 };
  return iceCache.v;
}

/* ---------- статические файлы ---------- */
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".json": "application/json",
  ".ico": "image/x-icon"
};
const CSP_HEAD = "default-src 'self'; ";
const CSP_REST = "style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self' CONNECT_HOSTS; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function cspFor(file, data, host) {
  // скрипты страницы разрешены по хешу, а не через 'unsafe-inline': внедрённый скрипт не выполнится
  const hh = typeof host === "string" && /^[A-Za-z0-9.\-:\[\]]{1,100}$/.test(host) ? "ws://" + host + " wss://" + host : "";   // WebSocket только на этот же адрес (старые браузеры не считают его «своим»)
  const REST = CSP_REST.replace(" CONNECT_HOSTS", hh ? " " + hh : "");
  if (path.basename(file) !== "index.html") return CSP_HEAD + "script-src 'self'; " + REST;
  const html = data.toString("utf8"), hashes = [], re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g; let m;
  while ((m = re.exec(html))) if (m[1].trim()) hashes.push("'sha256-" + crypto.createHash("sha256").update(m[1]).digest("base64") + "'");
  const val = CSP_HEAD + "script-src 'self' " + hashes.join(" ") + "; " + REST;
  return val;
}
function secHeaders(req) {
  const h = {
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "microphone=(self), camera=(self), geolocation=()", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin"
  };
  if (tls || String(req.headers["x-forwarded-proto"] || "").indexOf("https") === 0 || String(req.headers["cf-visitor"] || "").indexOf("https") >= 0) h["Strict-Transport-Security"] = "max-age=15552000";
  return h;
}

// ---- панель техобслуживания: /admin ----
function adminHttp(req, res, url, SH) {
  const secure = !!tls || String(req.headers["x-forwarded-proto"] || "").indexOf("https") === 0;
  // CORS: отдельная HTML-страница управления открывается с другого адреса; вход по токену, без cookie, поэтому доступ открыт
  const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "600" };
  const J = (code, obj, extra) => { res.writeHead(code, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, SH, CORS, extra || {})); res.end(JSON.stringify(obj)); };
  if (req.method === "OPTIONS" && url.indexOf("/admin/api/") === 0) { res.writeHead(204, Object.assign({}, SH, CORS)); return res.end(); }
  if (!ADMIN_PASSWORD) { res.writeHead(404, SH); return res.end("Не найдено"); }
  const cookieTok = (req.headers.cookie || "").match(/(?:^|;\s*)c0adm=([a-f0-9]{64})/);
  const bearerTok = (req.headers.authorization || "").match(/^Bearer ([a-f0-9]{64})$/);
  const tok = bearerTok ? bearerTok[1] : cookieTok ? cookieTok[1] : "";
  const authed = () => { const e = adminSess.get(tok); if (!e || e < Date.now()) { adminSess.delete(tok); return false; } return true; };
  if (url === "/admin" || url === "/admin/" || url === "/admin/admin.js") {
    const f = path.join(__dirname, "admin", url === "/admin/admin.js" ? "admin.js" : "index.html");
    return fs.readFile(f, (e, d) => {
      if (e) { res.writeHead(404, SH); return res.end(); }
      res.writeHead(200, Object.assign({ "Content-Type": url.endsWith(".js") ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" }, SH));
      res.end(d);
    });
  }
  if (req.method !== "POST" && url !== "/admin/api/status") return J(405, { ok: false, error: "method" });
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
  req.on("end", () => {
    if (url === "/admin/api/login") {
      const ip = wsIp(req), now = Date.now(), q = (adminTry.get(ip) || []).filter((t) => now - t < 600000);
      if (q.length >= 5) { adminTry.set(ip, q); return J(429, { ok: false, error: "rate" }); }
      let pw = ""; try { pw = String(JSON.parse(body).pw || ""); } catch (e) {}
      const same = crypto.timingSafeEqual(crypto.createHash("sha256").update(pw).digest(), crypto.createHash("sha256").update(ADMIN_PASSWORD).digest());
      if (!same) { q.push(now); adminTry.set(ip, q); return J(403, { ok: false, error: "bad" }); }
      adminTry.delete(ip);
      for (const [k, exp] of adminSess) if (exp < now) adminSess.delete(k);   // чистим просроченные сессии админки
      const t = crypto.randomBytes(32).toString("hex"); adminSess.set(t, now + 12 * 3600 * 1000);
      return J(200, { ok: true, token: t }, { "Set-Cookie": "c0adm=" + t + "; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=43200" + (secure ? "; Secure" : "") });
    }
    if (url === "/admin/api/logout") { adminSess.delete(tok); return J(200, { ok: true }, { "Set-Cookie": "c0adm=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0" + (secure ? "; Secure" : "") }); }
    if (!authed()) return J(401, { ok: false, error: "auth" });
    if (url === "/admin/api/status") return J(200, { ok: true, maint: MAINT, clients: wss.clients.size });
    if (url === "/admin/api/maint") {
      if (!String(req.headers["content-type"] || "").includes("application/json")) return J(415, { ok: false, error: "type" });
      let d = {}; try { d = JSON.parse(body) || {}; } catch (e) { return J(400, { ok: false, error: "json" }); }
      MAINT = { on: !!d.on, msg: String(d.msg || "").replace(/[\u0000-\u001f]/g, "").slice(0, 200) };
      try { fs.writeFileSync(MAINT_FILE, JSON.stringify(MAINT)); } catch (e) { return J(500, { ok: false, error: "save" }); }
      wss.clients.forEach((c) => send(c, { t: "maint", on: MAINT.on, msg: MAINT.msg }));
      console.log("Техобслуживание: " + (MAINT.on ? "ВКЛЮЧЕНО" : "выключено"));
      return J(200, { ok: true, maint: MAINT });
    }
    return J(404, { ok: false, error: "nf" });
  });
}
function serveStatic(req, res) {
  let url;
  try { url = decodeURIComponent(req.url.split("?")[0]); } catch (e) { res.writeHead(400, secHeaders(req)); return res.end(); }
  const SH = secHeaders(req);
  { const o = req.headers.origin; if (o && ALLOWED_ORIGINS.indexOf(o) >= 0) { SH["Access-Control-Allow-Origin"] = o; SH["Vary"] = "Origin"; } }   // клиент на другом сайте (Netlify) читает только /healthz и /ice.json
  if (url === "/healthz") { res.writeHead(200, SH); return res.end("ok"); }
  if (url === "/admin" || url.indexOf("/admin/") === 0) return adminHttp(req, res, url, SH);
  if (url === "/ice.json") {
    const hd = Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-cache" }, SH);
    if (process.env.ICE_SERVERS) { res.writeHead(200, hd); return res.end(process.env.ICE_SERVERS); }
    return iceServers().then((v) => { res.writeHead(200, hd); res.end(JSON.stringify(v)); });
  }
  if (url === "/rtc.json") {
    const hd = Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, SH);
    const st = rtc.status();
    if (!st.on) { res.writeHead(200, hd); return res.end(JSON.stringify({ on: false, reason: st.reason })); }
    return iceServers().then((ice) => {
      const relay = (Array.isArray(ice) ? ice : []).some((x) => x && /^turns?:/.test([].concat(x.urls || []).join(" ")));
      res.writeHead(200, hd); res.end(JSON.stringify({ on: true, url: "/rtc", relay: relay, ice: ice || [] }));
    });
  }
  if (url === "/rtc" && req.method === "POST") {
    return rtc.handleOffer(req, res, { wss: wss, onConnection: (ws, rq) => wss.emit("connection", ws, rq), ip: wsIp, rate: xLimit, canConnect: (ip) => !ipBanned(ip) && (connPerIp.get(ip) || 0) < MAX_CONN_IP });
  }
  if (url === "/") url = "/index.html";
  const file = path.normalize(path.join(PUBLIC, url));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) { res.writeHead(403, SH); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, Object.assign({ "Content-Type": "text/plain; charset=utf-8" }, SH)); return res.end("Не найдено"); }
    res.writeHead(200, Object.assign({
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": cspFor(file, data, req.headers.host)
    }, SH));
    res.end(data);
  });
}

if (server2) { server2.on("error", (e) => console.log("HTTPS-адрес не запущен (порт " + HTTPS_PORT + "):", e.message)); server2.listen(HTTPS_PORT, HOST); }
server.listen(PORT, HOST, () => {
  const turnOn = !!(process.env.TURN_URLS && process.env.TURN_SECRET);
  console.log(turnOn ? "TURN для звонков: настроен" : "TURN для звонков: НЕ настроен, через мобильный интернет и строгие роутеры звонки могут не соединяться (см. README, раздел TURN)");
  if (!turnOn) console.log("  Укажите TURN_URLS и TURN_SECRET (свой coturn, см. coturn/)");
  console.log("\nC0nnect kz запущен.");
  console.log("  На этом компьютере:  " + SCHEME + "://localhost:" + PORT);
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((n) => (nets[n] || []).forEach((a) => {
    if (a.family === "IPv4" && !a.internal) console.log("  В вашей сети Wi-Fi:  " + SCHEME + "://" + a.address + ":" + PORT);
  }));
  if (tls2) {
    console.log("\n  ДЛЯ ТЕЛЕФОНА И ДРУГИХ УСТРОЙСТВ (вход и шифрование работают только по HTTPS):");
    Object.keys(nets).forEach((n) => (nets[n] || []).forEach((a) => { if (a.family === "IPv4" && !a.internal) console.log("    https://" + a.address + ":" + HTTPS_PORT); }));
    console.log("  Браузер покажет предупреждение о сертификате: нажмите «Дополнительно» → «Всё равно перейти». Это нужно один раз.");
  }
  if (!tls && !tls2) console.log("\nЗвонки и голосовые на телефонах работают только по HTTPS (см. README). На этом компьютере localhost подходит.");
  let legacy = 0; store.forEach((v, k) => { if (/^profiles\/[A-Za-z0-9]{8}$/.test(k) && !store.has("auth/" + k.slice(9))) legacy++; });
  if (legacy) console.log("\nАккаунтов без пароля: " + legacy + (STRICT ? " (закрыты режимом STRICT=1)." : ". Они работают как раньше, но не защищены: попросите владельцев задать пароль, потом включите STRICT=1."));
  console.log("\nОстановить: Ctrl+C\n");
});
