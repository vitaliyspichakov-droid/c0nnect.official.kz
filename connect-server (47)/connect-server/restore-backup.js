#!/usr/bin/env node
"use strict";
/* Восстановление из зашифрованного архива: BACKUP_PASS=пароль node restore-backup.js <архив.c0bk> <папка назначения>
   Остановите сервер перед восстановлением. В папку попадут data.json, data.key и blobs/. */
const fs = require("fs"), path = require("path"), { restoreArchive } = require("./backup");
const [file, dir] = process.argv.slice(2);
if (!file || !dir || !process.env.BACKUP_PASS) { console.error("Использование: BACKUP_PASS=пароль node restore-backup.js <архив.c0bk> <папка>"); process.exit(2); }
fs.mkdirSync(dir, { recursive: true });
restoreArchive(file, process.env.BACKUP_PASS, path.resolve(dir)).then((n) => console.log("Восстановлено файлов:", n.length, "->", path.resolve(dir))).catch((e) => { console.error("Не удалось:", e.message); process.exit(1); });
