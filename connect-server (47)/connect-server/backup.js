"use strict";
/* Зашифрованные архивы резервных копий (формат C0BK1).
   Файл = "C0BK1\n" + соль(16) + iv(12) + AES-256-GCM(gzip(записи)) + тег(16). Ключ = scrypt(пароль, соль).
   Запись = длина имени(2) + имя + размер(8) + содержимое. Пароль задаёт владелец (BACKUP_PASS) и он не лежит рядом с данными,
   поэтому архив можно хранить вне сервера и восстановить на новой машине (в архив входит и data.key). */
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto"), zlib = require("zlib");
const http = require("http"), https = require("https");
const { pipeline } = require("stream/promises"), { Readable, Writable } = require("stream");
const MAGIC = Buffer.from("C0BK1\n"), HEAD = MAGIC.length + 16 + 12;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const SAFE = /^(data\.json|data\.key|blobs\/[A-Za-z0-9._-]{1,200})$/;
const keyFor = (pass, salt) => crypto.scryptSync(String(pass), salt, 32, SCRYPT);

async function* entries(files) {
  for (const f of files) {
    const size = fs.statSync(f.path).size, name = Buffer.from(f.name, "utf8");
    const h = Buffer.alloc(2 + name.length + 8); h.writeUInt16BE(name.length, 0); name.copy(h, 2); h.writeBigUInt64BE(BigInt(size), 2 + name.length);
    yield h;
    if (size) for await (const ch of fs.createReadStream(f.path)) yield ch;
  }
}

/** files: [{name, path}] -> зашифрованный архив outFile */
async function makeArchive(files, pass, outFile) {
  if (!pass) throw new Error("не задан пароль архива");
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", keyFor(pass, salt), iv), tmp = outFile + ".part";
  fs.writeFileSync(tmp, Buffer.concat([MAGIC, salt, iv]), { mode: 0o600 });
  try {
    await pipeline(Readable.from(entries(files)), zlib.createGzip({ level: 6 }), c, fs.createWriteStream(tmp, { flags: "a", mode: 0o600 }));
    fs.appendFileSync(tmp, c.getAuthTag()); fs.renameSync(tmp, outFile);
  } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* нет файла */ } throw e; }
  return outFile;
}

/** Распаковывает в targetDir. Сначала во временную папку, и только после проверки тега переносит: подделка не попадёт в данные. */
async function restoreArchive(file, pass, targetDir) {
  const st = fs.statSync(file); if (st.size < HEAD + 16) throw new Error("файл слишком короткий");
  const fd = fs.openSync(file, "r"), head = Buffer.alloc(HEAD), tag = Buffer.alloc(16);
  fs.readSync(fd, head, 0, HEAD, 0); fs.readSync(fd, tag, 0, 16, st.size - 16); fs.closeSync(fd);
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("это не архив C0BK1");
  const d = crypto.createDecipheriv("aes-256-gcm", keyFor(pass, head.subarray(MAGIC.length, MAGIC.length + 16)), head.subarray(MAGIC.length + 16, HEAD)); d.setAuthTag(tag);
  const tmp = fs.mkdtempSync(path.join(targetDir, ".restore-")), names = [];
  let buf = Buffer.alloc(0), cur = null, ws = null;
  const parser = new Writable({
    write(chunk, e, cb) {
      try {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          if (cur) {
            const take = Math.min(cur.left, buf.length); if (!take) break;
            ws.write(buf.subarray(0, take)); cur.left -= take; buf = buf.subarray(take);
            if (cur.left === 0) { ws.end(); cur = null; ws = null; continue; } else break;
          }
          if (buf.length < 2) break; const nl = buf.readUInt16BE(0); if (buf.length < 2 + nl + 8) break;
          const name = buf.subarray(2, 2 + nl).toString("utf8"), size = Number(buf.readBigUInt64BE(2 + nl));
          if (!SAFE.test(name)) { const er = new Error("в архиве недопустимое имя файла"); er.own = true; throw er; };
          const fp = path.join(tmp, name.split("/").join(path.sep)); fs.mkdirSync(path.dirname(fp), { recursive: true });
          ws = fs.createWriteStream(fp, { mode: 0o600 }); names.push(name); buf = buf.subarray(2 + nl + 8); cur = { left: size };
          if (size === 0) { ws.end(); cur = null; ws = null; }
        }
        cb();
      } catch (er) { cb(er); }
    },
    final(cb) { if (cur) return cb(new Error("архив оборван")); cb(); }
  });
  try {
    await pipeline(fs.createReadStream(file, { start: HEAD, end: st.size - 17 }), d, zlib.createGunzip(), parser);
    if (!names.includes("data.json")) throw new Error("в архиве нет data.json");
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(e.own || /^в архиве/.test(e.message) ? e.message : "неверный пароль или архив повреждён");
  }
  for (const n of names) { const to = path.join(targetDir, n.split("/").join(path.sep)); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(path.join(tmp, n.split("/").join(path.sep)), to); }
  fs.rmSync(tmp, { recursive: true, force: true });
  return names;
}

/** Проверка: архив расшифровывается и содержит data.json (в одноразовую папку, потом удаляется). */
async function verifyArchive(file, pass) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c0bk-"));
  try { return (await restoreArchive(file, pass, dir)).length; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** PUT архива на WebDAV/Nextcloud/любой HTTP-приёмник. В url можно писать {name}. */
function uploadPut(urlTpl, file, auth) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlTpl.replace("{name}", encodeURIComponent(path.basename(file)))), lib = u.protocol === "http:" ? http : https;
    const req = lib.request(u, { method: "PUT", headers: Object.assign({ "Content-Type": "application/octet-stream", "Content-Length": fs.statSync(file).size }, auth ? { Authorization: auth } : {}) }, (r) => {
      r.resume(); r.on("end", () => (r.statusCode >= 200 && r.statusCode < 300 ? resolve(r.statusCode) : reject(new Error("HTTP " + r.statusCode))));
    });
    req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error("таймаут"))); req.on("error", reject);
    fs.createReadStream(file).on("error", reject).pipe(req);
  });
}

module.exports = { makeArchive, restoreArchive, verifyArchive, uploadPut };
