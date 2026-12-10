#!/usr/bin/env bash
# Локальная проверка без внешних аккаунтов: шлюз, демо-база и демо-скиллы из шаблонов, токен Анны на 1 день.
# Запуск из любой папки: ./scripts/demo.sh   Порт: PORT=3100 ./scripts/demo.sh   Папка демо: DEMO_DIR=/tmp/demo ./scripts/demo.sh
set -euo pipefail

command -v git >/dev/null || { echo "error: нужен git" >&2; exit 1; }
command -v node >/dev/null || { echo "error: нужен Node.js 24 или новее" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || { echo "error: нужен Node.js 24 или новее, сейчас $(node -v)" >&2; exit 1; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${DEMO_DIR:-$(mktemp -d)}"
PORT="${PORT:-3000}"
mkdir -p "$WORK"

for part in brain skills; do
  [ -d "$WORK/$part/.git" ] && continue
  cp -R "$ROOT/templates/$part" "$WORK/$part"
  git -C "$WORK/$part" init -q -b main
  git -C "$WORK/$part" add .
  git -C "$WORK/$part" -c user.name="Company OS demo" -c user.email="demo@example.com" commit -q -m "init"
done

cd "$ROOT/gateway"
[ -d node_modules ] || npm ci --silent
npm run build --silent

export BRAIN_DIR="$WORK/brain" SKILLS_DIR="$WORK/skills" DB_PATH="$WORK/gateway.db" PORT
(umask 077 && node dist/cli.js token issue anna --days 1 | tail -n 1 > "$WORK/token")

node dist/index.js &
GATEWAY_PID=$!
trap 'kill "$GATEWAY_PID" 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 30); do curl -sf "localhost:$PORT/health" >/dev/null && break; sleep 0.5; done

call() {
  echo "--- $1"
  curl -s "localhost:$PORT/v1/tools/$1" -H "Authorization: Bearer $(cat "$WORK/token")" -H 'content-type: application/json' -d "$2"
  echo
}
call whoami '{}'
call brain_search '{"query":"звонок","limit":1}'
call open '{"path":"skills/"}'
call brain_write '{"action":"create","path":"product/features/demo-note.md","fields":{"title":"Демо-заметка","access":["team"],"owner":"anna","kind":"process"},"body":"Проверка записи.","comment":"демо: проверка записи","dry_run":true}'

cat <<MSG

Шлюз работает: http://localhost:$PORT  (Ctrl+C останавливает его)
Демо-база и скиллы: $WORK
Токен Анны на 1 день лежит в файле $WORK/token. В чат его не вставляйте.
Подключить Claude Code (введите команду сами в терминале):
  claude mcp add --transport http company-os http://localhost:$PORT/mcp --header "Authorization: Bearer \$(cat $WORK/token)"
MSG
wait "$GATEWAY_PID"
