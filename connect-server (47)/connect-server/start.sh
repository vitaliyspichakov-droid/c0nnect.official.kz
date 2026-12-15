#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --omit=dev
# автоперезапуск при падении; если сервер падает чаще 5 раз подряд быстрее чем за 10 секунд, останавливаемся
fails=0
while true; do
  t0=$(date +%s); node server.js; code=$?
  [ "$code" -eq 0 ] && exit 0
  if [ $(( $(date +%s) - t0 )) -lt 10 ]; then fails=$((fails+1)); else fails=0; fi
  if [ "$fails" -ge 5 ]; then echo "Сервер падает сразу после запуска. Проверьте сообщение об ошибке выше."; exit 1; fi
  echo "Сервер остановился (код $code), перезапуск через 3 с (Ctrl+C — выход)"; sleep 3
done
