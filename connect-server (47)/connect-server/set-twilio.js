// Записывает TWILIO_ACCOUNT_SID и TWILIO_AUTH_TOKEN в settings.env рядом с server.js.
// Запуск: node set-twilio.js  (значения вводятся в терминале, в чат их не отправляйте)
const fs = require("fs"), path = require("path"), readline = require("readline");
const file = path.join(__dirname, "settings.env");

function readLines(n) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      // ввод из пайпа: читаем строки подряд
      const rl = readline.createInterface({ input: process.stdin });
      const got = [];
      rl.on("line", (l) => { got.push(l.trim()); if (got.length === n) { rl.close(); resolve(got); } });
      rl.on("close", () => { while (got.length < n) got.push(""); resolve(got); });
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const got = [];
    const ask = (q, secret) => new Promise((res) => {
      if (secret) rl._writeToOutput = (s) => rl.output.write(/^\s*$|\u001b/.test(s) || s.indexOf(q) >= 0 ? s : s.replace(/[^\r\n]/g, "*"));
      rl.question(q, (a) => { process.stdout.write("\n"); res(a.trim()); });
    });
    (async () => {
      got.push(await ask("Account SID (начинается с AC): ", false));
      got.push(await ask("Auth Token (ввод скрыт): ", true));
      rl.close(); resolve(got);
    })();
  });
}

(async () => {
  const clean = (v) => String(v || "").replace(/[\u200b-\u200f\ufeff]/g, "").replace(/^["'“”‘’`\s]+|["'“”‘’`\s]+$/g, "").replace(/\s+/g, "");
  const [sid0, tok0] = await readLines(2);
  const sid = clean(sid0), tok = clean(tok0);
  if (!/^AC[0-9a-f]{32}$/i.test(sid)) {
    console.log("Account SID не принят: получено символов " + sid.length + " (нужно 34), начинается с AC: " + (/^AC/i.test(sid) ? "да" : "нет") + ". Файл не записан.");
    process.exit(1);
  }
  if (!/^[0-9a-f]{32}$/i.test(tok)) {
    console.log("Auth Token не принят: получено символов " + tok.length + " (нужно 32, только hex). Файл не записан.");
    process.exit(1);
  }
  const base = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : (fs.existsSync(file + ".example") ? fs.readFileSync(file + ".example", "utf8") : "");
  const kept = base.split(/\r?\n/).filter((l) => !/^\s*#?\s*TWILIO_(ACCOUNT_SID|AUTH_TOKEN)\s*=/.test(l));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  kept.push("TWILIO_ACCOUNT_SID=" + sid, "TWILIO_AUTH_TOKEN=" + tok, "");
  fs.writeFileSync(file, kept.join("\n"), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (e) {}
  console.log("Записано: " + file + ". Перезапустите сервер и проверьте строку «TURN для звонков: настроен».");
})();
