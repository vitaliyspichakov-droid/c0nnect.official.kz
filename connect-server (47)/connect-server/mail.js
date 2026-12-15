"use strict";
// Отправка писем через SMTP (Gmail: smtp.gmail.com:465, TLS сразу). Без сторонних пакетов.
// Настройки из settings.env: SMTP_USER (почта Gmail), SMTP_PASS (пароль приложения), SMTP_HOST, SMTP_PORT, MAIL_FROM.
const tls = require("tls");

function cfg() {
  const user = process.env.SMTP_USER || "", pass = process.env.SMTP_PASS || "";
  if (!user || !pass) return null;
  return { host: process.env.SMTP_HOST || "smtp.gmail.com", port: Number(process.env.SMTP_PORT || 465), user, pass, from: process.env.MAIL_FROM || user };
}

// Адрес проверяется тем же строгим правилом, что и при входе (зона только из букв).
const EMAIL_OK = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i;

function send(to, subject, text, done) {
  if (process.env.MAIL_OUTBOX_FILE) {                                              // только для тестов: письмо записывается в файл вместо отправки
    try { require("fs").appendFileSync(process.env.MAIL_OUTBOX_FILE, JSON.stringify({ to, subject, text }) + "\n"); } catch (e) {}
    return done && done(true);
  }
  const c = cfg();
  if (!c) { console.log("mail: почта не настроена (SMTP_USER/SMTP_PASS пусты в settings.env), письмо не отправлено"); return done && done(false); }
  if (!EMAIL_OK.test(to)) { console.log("mail: адрес получателя не подходит, письмо не отправлено"); return done && done(false); }
  console.log("mail: отправляю письмо на почту пользователя...");
  let buf = "", step = 0, finished = false;
  const sock = tls.connect({ host: c.host, port: c.port, servername: c.host, timeout: 15000 });
  const finish = (ok) => { if (finished) return; finished = true; console.log(ok ? "mail: письмо отправлено" : "mail: ошибка отправки (проверьте SMTP_USER, SMTP_PASS и пароль приложения)"); try { sock.end(); } catch (e) {} done && done(ok); };
  const cmds = [
    () => "EHLO c0nnect.local",
    () => "AUTH LOGIN",
    () => Buffer.from(c.user).toString("base64"),
    () => Buffer.from(c.pass).toString("base64"),
    () => "MAIL FROM:<" + c.from + ">",
    () => "RCPT TO:<" + to + ">",
    () => "DATA",
    () => {
      const enc = (s) => "=?UTF-8?B?" + Buffer.from(s, "utf8").toString("base64") + "?=";
      const body = text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
      return "From: C0nnect <" + c.from + ">\r\nTo: <" + to + ">\r\nSubject: " + enc(subject) + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n" + body + "\r\n.";
    },
    () => "QUIT",
  ];
  // Код ответа каждого шага: 250 — ок, 334 — ждём base64, 354 — можно слать письмо, 235 — вход принят.
  const okCodes = [[220], [250], [334], [334], [235], [250], [250], [354], [250], [221]];
  sock.setEncoding("utf8");
  sock.on("timeout", () => finish(false));
  sock.on("error", () => finish(false));
  sock.on("data", (d) => {
    buf += d;
    // Ответ может прийти по частям: ждём строку с кодом и пробелом.
    const lines = buf.split("\r\n"); buf = lines.pop();
    for (const line of lines) {
      if (/^\d{3}-/.test(line)) continue;                 // многострочный ответ, ждём последнюю строку
      const code = Number(line.slice(0, 3));
      if (!okCodes[step] || okCodes[step].indexOf(code) < 0) return finish(false);
      step++;
      if (step >= cmds.length + 1 || (step === cmds.length + 1)) return finish(true);
      sock.write(cmds[step - 1]() + "\r\n");
    }
  });
  // Первый шаг: приветствие сервера (220) уже пришло; дальше команды по очереди.
  step = 0;
}

module.exports = { send, cfg, EMAIL_OK };
