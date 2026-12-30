# Telegram MCP Starter

Локальный source distribution для подключения Telegram user account к MCP-клиентам. Runtime работает через MTProto и предоставляет инструменты для чтения, поиска, управления сообщениями, чатами и медиа, а также инструменты для Telegram Mini Apps.

## Установка

Требуется Node.js 22 или новее. Используйте поддерживаемый интерактивный установщик: он фиксирует release source по commit SHA, собирает закреплённый runtime и применяет проверяемые расширения.

**macOS / Linux**

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/alexfisenkov/telegram-mcp-starter/main/install.sh)
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/alexfisenkov/telegram-mcp-starter/main/install.ps1 | iex
```

Эти install URL сохраняются для существующих пользователей. Установщик интерактивно принимает API credentials и пароль 2FA только в локальном терминале; пользователь сканирует QR с телефона. Не присылайте секреты в AI-чат. Полный плейбук для агента: [AGENT.md](AGENT.md).

Upstream npm/npx или бинарник сами по себе не содержат расширений этого дистрибутива. Не используйте прямую upstream install-команду вместо поддерживаемого установщика.

## Возможности и состав

Базовый каталог содержит 184 инструмента; ещё 13 регистрируются только при включении opt-in групп `MCP_TELEGRAM_ENABLE_GROUP_CALLS=1`, `MCP_TELEGRAM_ENABLE_STARS=1` и `MCP_TELEGRAM_ENABLE_QUICK_REPLIES=1` (всего 197). Подробности и имена — [справочник инструментов](docs/TOOLS.md).

Сборка закрепляет `@overpod/mcp-telegram@1.43.1`, alias `telegram` → `teleproto@1.233.0` и Playwright 1.62.1; локальная версия Node должна быть 22+. Runtime включает 20 проверенных postimages: 15 upstream-файлов и 5 файлов расширений. Версии и hash allowlist хранятся в [runtime manifest](runtime/manifest.json), описание границ — в [архитектуре](docs/ARCHITECTURE.md).

С версии 2.2.0 runtime работает на teleproto 1.233.0 с новым сетевым ядром: оно переживает сон компьютера и полуоткрытые соединения, а разовая ошибка ключа на стороне Telegram его не стирает. Защита от второго соединения на том же ключе (`AUTH_KEY_DUPLICATED`) перенесена на это ядро; если она не встала, runtime честно отказывается подключаться. Страж ключа действует и после QR-входа. Долгий FLOOD_WAIT одного скачивания не прячет обрыв параллельного. Контейнер Telegram для Mini Apps ставится только в главный фрейм домена приложения, как в настоящих клиентах; ушёл апп на другой домен — `telegram-open-mini-app` с `render` об этом предупредит. Строка сессии совместима с 2.1.1 в обе стороны. Шифрование teleproto использует `cifrante` с готовыми сборками под Windows, macOS и Linux (x64 и arm64), lockfile закрепляет все варианты.

В 2.3.0 появился `telegram-restrict-user`: ограничить одного участника супергруппы на срок (`30m`, `2h`, `7d` или явное `forever`), не удаляя его из группы. По умолчанию запрещены сообщения и медиа, параметр `deny` сужает запрет. После записи состояние перечитывается, расхождение попадает в ответ. Снимает ограничение `telegram-unban-user`. У `telegram-ban-user` появился необязательный `duration`, а список участников отличает ограниченных от забаненных. `telegram-set-admin` принимает `rights` — точный список прав, например `["deleteMessages"]`; если аккаунту не хватает прав для назначения, ошибка их называет. Поведение проверено на синтетических объектах библиотеки, без обращения к Telegram.

В 2.2.1 снова работают темы форума: `telegram-create-topic`, `telegram-edit-topic`, `telegram-delete-topic`, `telegram-pin-topic` и `telegram-reorder-pinned-topics` вызывают методы `messages.*` с `peer`, которые есть в схеме teleproto 1.233.0. `telegram-set-admin` теперь выдаёт и право управлять темами, и права на истории; назначать других админов и действовать анонимно он по-прежнему не позволяет. Поведение проверено на синтетических объектах библиотеки, без обращения к Telegram.

Кнопки из нового teleproto TL keyboard layer и legacy GramJS теперь приводятся к общей форме для чтения и нажатия. `telegram-press-button` выполняет только callback-кнопки; URL и WebView остаются отдельными действиями, а кнопки с 2FA не поддерживаются этим инструментом. Совместимость проверена на синтетических объектах библиотеки, без обращения к реальному Telegram-боту.

Playwright package установлен, однако Chromium может отсутствовать. Если Mini App browser-инструмент сообщает об этом, пользователь может установить совместимый browser runtime отдельной командой `npx playwright install chromium` после основной установки. Эта команда скачивает браузер и не запускается установщиком автоматически.

## Проверка

Установщик завершает работу только после авторизованного read-only `doctor --status`: тот вызывает `telegram-status` и требует подтвердить подключённое состояние. Для безопасной диагностики каталога без авторизации:

```bash
node ~/.telegram-mcp/server/doctor.mjs ~/.telegram-mcp/run.sh
```

На Windows передайте `cmd /c` и путь к `run.cmd`. Обычный doctor использует синтетическое окружение, отсутствующий session path и dead loopback proxy; он выполняет MCP initialize + tools/list, не читая аккаунт. Подробно: [проверка](docs/07-verify.md), [устранение неполадок](docs/TROUBLESHOOTING.md).

## Безопасность

Установленная сессия даёт доступ к аккаунту. Защищайте `telegram.env` и файл сессии, не коммитьте и не отправляйте их. Перед отправкой сообщений и другими действиями от имени владельца сверяйте цель и содержание с поручением пользователя. См. [безопасность](docs/SECURITY.md).

## Документы

[Установка macOS](docs/02-macos.md) · [Windows](docs/03-windows.md) · [Linux](docs/04-linux.md) · [Claude Desktop](docs/05-claude-desktop.md) · [Claude Code](docs/06-claude-code.md) · [несколько клиентов](docs/08-multi-agent.md) · [FAQ](docs/FAQ.md) · [архитектура и выпуск](docs/ARCHITECTURE.md).

Существующие lesson URLs и public installer URLs сохраняются. Репозиторий лицензирован по MIT; upstream-компонент и его лицензия описаны в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
