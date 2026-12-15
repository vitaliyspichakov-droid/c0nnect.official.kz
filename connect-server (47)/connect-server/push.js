"use strict";
// Web Push без тела сообщения: сервер не видит текст (он зашифрован), поэтому шлёт только «толчок»,
// а служебный скрипт (sw.js) показывает уведомление «Новое сообщение». Подпись VAPID (ES256) делается стандартным crypto.
const crypto = require("crypto");
const https = require("https");

// Адрес для отправки принимается только от известных push-служб браузеров (защита от подмены адреса).
const HOST_OK = /(^|\.)(googleapis\.com|mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;

function newKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const j = publicKey.export({ format: "jwk" });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]).toString("base64url");
  return { priv: privateKey.export({ type: "pkcs8", format: "pem" }), pub };
}

function okEndpoint(ep) {
  if (typeof ep !== "string" || ep.length > 700) return false;
  let u; try { u = new URL(ep); } catch (e) { return false; }
  return u.protocol === "https:" && !u.port && !u.username && !u.password && HOST_OK.test(u.hostname);
}

function authHeader(keys, aud, contact, nowSec) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = b({ typ: "JWT", alg: "ES256" }), body = b({ aud, exp: (nowSec || Math.floor(Date.now() / 1000)) + 12 * 3600, sub: contact });
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), { key: keys.priv, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return "vapid t=" + head + "." + body + "." + sig + ", k=" + keys.pub;
}

// cb(statusCode) — 404/410 означает, что подписка устарела и её надо удалить
function send(keys, contact, ep, cb) {
  if (!okEndpoint(ep)) return cb && cb(410);
  const u = new URL(ep);
  const req = https.request(ep, { method: "POST", timeout: 8000, headers: { Authorization: authHeader(keys, u.origin, contact), TTL: "86400", Urgency: "high", "Content-Length": "0" } }, (res) => { res.resume(); cb && cb(res.statusCode); });
  req.on("error", () => cb && cb(0));
  req.on("timeout", () => req.destroy());
  req.end();
}

module.exports = { newKeys, okEndpoint, authHeader, send };
