#!/usr/bin/env python3
"""Запуск сервера C0nnect через Python (вместо start.bat / start.sh). Работает на Windows, Linux и macOS.

    python start.py               обычный запуск
    python start.py --port 8080   другой порт (то же, что переменная PORT)

Что делает: проверяет, что установлен Node.js, при первом запуске ставит зависимости (npm install),
запускает server.js и перезапускает его, если он упал. Если сервер падает сразу после запуска пять раз
подряд, останавливается и показывает сообщение. Настройки (TURN, резервные копии и т.д.) читаются
сервером из файла settings.env рядом с server.js. Только стандартная библиотека Python, ничего ставить не нужно.
"""
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def say(msg):
    print(msg, flush=True)


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")   # чтобы русский текст не ломался в консоли Windows
    except Exception:
        pass
    os.chdir(HERE)
    env = dict(os.environ)
    args = sys.argv[1:]
    if "--port" in args:
        i = args.index("--port")
        if i + 1 >= len(args) or not args[i + 1].isdigit() or not (0 < int(args[i + 1]) < 65536):
            say("Укажите порт числом, например: python start.py --port 8080")
            return 2
        env["PORT"] = args[i + 1]
    node = shutil.which("node")
    if not node:
        say("Не найден Node.js. Сервер C0nnect написан на Node.js, Python его только запускает.")
        say("Скачайте и установите Node.js (версия 18 или новее) с https://nodejs.org и запустите снова.")
        return 1
    if not os.path.isdir(os.path.join(HERE, "node_modules")):
        npm = shutil.which("npm")
        if not npm:
            say("Не найден npm (он ставится вместе с Node.js). Переустановите Node.js.")
            return 1
        say("Первый запуск: устанавливаю зависимости (npm install)…")
        if subprocess.call([npm, "install", "--omit=dev"], cwd=HERE, env=env) != 0:
            say("Не удалось установить зависимости. Проверьте интернет и повторите.")
            return 1
    fails = 0
    while True:
        t0 = time.time()
        proc = subprocess.Popen([node, "server.js"], cwd=HERE, env=env)
        try:
            code = proc.wait()
        except KeyboardInterrupt:                                     # Ctrl+C: аккуратно останавливаем сервер и выходим
            say("\nОстанавливаю сервер…")
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
            return 0
        if code == 0:
            return 0
        fails = fails + 1 if time.time() - t0 < 10 else 0
        if fails >= 5:
            say("Сервер падает сразу после запуска. Проверьте сообщение об ошибке выше.")
            return 1
        say("Сервер остановился (код %s), перезапуск через 3 с (Ctrl+C — выход)" % code)
        try:
            time.sleep(3)
        except KeyboardInterrupt:
            return 0


if __name__ == "__main__":
    sys.exit(main())
