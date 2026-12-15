"use strict";
// Вход через WebRTC: браузер соединяется с сервером по каналу данных WebRTC, а клиент при этом может идти только через TURN
// (iceTransportPolicy: relay). Для этого на сервере нужна библиотека werift: `npm install werift` в папке сервера.
// Включается переменной RTC=1. Без библиотеки или без RTC=1 модуль ничего не делает, и работает обычный WebSocket.
// Для каждого канала создаётся объект, который ведёт себя как WebSocket: сервер использует его так же, как обычное соединение.
const EventEmitter = require("events");

let werift = null, loadErr = "";
try { werift = require("werift"); } catch (e) { loadErr = String(e.message || e).split("\n")[0]; }

function enabled() { return process.env.RTC === "1" && !!werift; }
function status() { return { on: enabled(), reason: process.env.RTC !== "1" ? "off" : werift ? "" : "werift не установлен: " + loadErr }; }

// Объект-«сокет» поверх канала данных. Поля и методы совпадают с тем, что использует server.js у WebSocket.
class RtcSocket extends EventEmitter {
  constructor(pc, dc, ip, ua) {
    super();
    this.pc = pc; this.dc = dc; this.ip = ip; this.ua = ua;
    this.readyState = 1; this.isAlive = true;
    this.onClose = null;
  }
  send(data) {
    if (this.readyState !== 1) return;
    try { this.dc.send(typeof data === "string" ? data : Buffer.from(data)); } catch (e) { this.terminate(); }
  }
  ping() { if (this.readyState === 1) this.emit("pong"); }    // канал сам держит связь, поэтому отвечаем сразу
  terminate() { this.close(); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    try { this.dc.close(); } catch (e) {}
    try { this.pc.close(); } catch (e) {}
    if (this.onClose) this.onClose(this);
    this.emit("close");
  }
}

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function portRange() {
  const a = Number(process.env.RTC_PORT_MIN), b = Number(process.env.RTC_PORT_MAX);
  return a > 0 && b > a ? [a, b] : undefined;
}

// POST /rtc: тело {sdp} от браузера, ответ {sdp} от сервера. Вариант «одним запросом»: ответ приходит после сбора адресов.
// ctx: { wss, onConnection(ws, req), ip(req), rate(key, max, ms) }
async function handleOffer(req, res, ctx) {
  if (!enabled()) return sendJson(res, 404, { error: "rtc_off" });
  const ip = ctx.ip(req), ua = String(req.headers["user-agent"] || "").slice(0, 160);
  if (!ctx.rate("rtc:" + ip, 20, 60000)) return sendJson(res, 429, { error: "rate" });
  if (ctx.canConnect && !ctx.canConnect(ip)) return sendJson(res, 429, { error: "limit" });   // тот же лимит соединений с одного IP, что и у WebSocket
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 20000) return sendJson(res, 413, { error: "big" }); }
  let sdp = "";
  try { sdp = String(JSON.parse(body).sdp || ""); } catch (e) { return sendJson(res, 400, { error: "bad" }); }
  if (!sdp || sdp.length > 15000 || sdp.indexOf("v=0") !== 0) return sendJson(res, 400, { error: "bad" });

  const pc = new werift.RTCPeerConnection(portRange() ? { icePortRange: portRange() } : {});
  let rs = null;
  pc.ondatachannel = (ev) => {
    const channel = ev.channel;
    if (rs || !channel || channel.label !== "c0") return;
    rs = new RtcSocket(pc, channel, ip, ua);
    rs.onClose = () => ctx.wss.clients.delete(rs);
    channel.onmessage = (msg) => rs.emit("message", Buffer.from(typeof msg.data === "string" ? msg.data : msg.data));
    channel.onclose = () => rs.close();
    ctx.wss.clients.add(rs);
    ctx.onConnection(rs, { headers: { "user-agent": ua }, socket: { remoteAddress: ip } });
  };
  pc.onconnectionstatechange = () => { if (rs && (pc.connectionState === "failed" || pc.connectionState === "closed")) rs.close(); };
  setTimeout(() => { if (!rs) { try { pc.close(); } catch (e) {} } }, 15000).unref();

  try {
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
  } catch (e) {
    try { pc.close(); } catch (x) {}
    return sendJson(res, 400, { error: "sdp" });
  }
  sendJson(res, 200, { sdp: pc.localDescription.sdp });
}

module.exports = { enabled, status, handleOffer, RtcSocket };
