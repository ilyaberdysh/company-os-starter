# Локальная проверка входа без Google

**Только для локальной проверки. В прод не ставить.** Мок в этой папке пускает любого, кто назовёт почту. Образ шлюза его не содержит: Dockerfile копирует только `src/`.

`oidc-mock.mjs` заменяет SSO компании: шлюз ведёт человека на мок, мок возвращает почту, шлюз сверяет её с `people.yaml` и включает OAuth. Так проходят проверки этапа 2, которым нужен SSO: `/.well-known/oauth-authorization-server`, заголовок `WWW-Authenticate`, вход MCP-клиента по OAuth.

## Запуск

Терминал 1, мок. Без `MOCK_EMAIL` мок показывает форму с полем «почта»:

```bash
cd gateway
MOCK_EMAIL=anna@example.com node dev/oidc-mock.mjs
```

Терминал 2, шлюз. Почта в `MOCK_EMAIL` и в `SSO_ALLOWED_DOMAIN` должна быть из `people.yaml` вашей базы. Значения `SSO_CLIENT_ID` и `SSO_CLIENT_SECRET` совпадают с `mock-client` и `mock-secret`:

```bash
cd gateway
npm ci && npm run build
PUBLIC_URL=http://localhost:3000 \
SSO_ISSUER=http://localhost:9000 SSO_AUTH_URL=http://localhost:9000/auth SSO_TOKEN_URL=http://localhost:9000/token \
SSO_CLIENT_ID=mock-client SSO_CLIENT_SECRET=mock-secret SSO_ALLOWED_DOMAIN=example.com \
BRAIN_DIR=<клон базы знаний> SKILLS_DIR=<клон скиллов> DB_PATH=/tmp/demo-gateway.db npm start
```

Терминал 3, проверки этапа 2:

```bash
curl -s localhost:3000/health
curl -si -X POST localhost:3000/mcp -H 'content-type: application/json' -d '{}' | head -5     # 401 и www-authenticate
curl -s localhost:3000/.well-known/oauth-authorization-server                                  # JSON с issuer
claude mcp add --transport http company-os http://localhost:3000/mcp                           # затем /mcp и Authenticate
```

Claude Code открывает `http://localhost:3000/oauth/authorize`, шлюз ведёт на мок, мок сразу возвращает почту из `MOCK_EMAIL`, и остаётся нажать «Разрешить» на странице шлюза. Почта не из `people.yaml` получает отказ на странице входа.

## Переменные мока

| Переменная | По умолчанию | Что задаёт |
| --- | --- | --- |
| `MOCK_PORT` | `9000` | порт, мок слушает только `127.0.0.1` |
| `MOCK_CLIENT_ID` | `mock-client` | должен совпасть с `SSO_CLIENT_ID` |
| `MOCK_CLIENT_SECRET` | `mock-secret` | должен совпасть с `SSO_CLIENT_SECRET` |
| `MOCK_EMAIL` | пусто | почта для входа без формы |

Мок не запускается при `NODE_ENV=production`. Тест `src/oidc-mock.test.ts` проводит через него полный вход.
