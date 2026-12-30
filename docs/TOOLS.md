# Все инструменты по категориям (187 по умолчанию + 13 опциональных)

Полный справочник того, что Claude может делать в вашем Telegram после подключения. Названия инструментов приведены для понимания — **запоминать их не нужно**: пишете Claude обычным языком («перешли это сообщение Ивану»), он сам выбирает инструмент.

Каталог сверяется с runtime fixtures проекта. Инструменты с пометкой *(Premium)* требуют Telegram Premium на вашем аккаунте. Описание полного состава и границ расширений: [архитектура](ARCHITECTURE.md).

## Подключение
`telegram-status` (кто я / всё ли работает), `telegram-login` (вход по QR), `telegram-logout`

## Сообщения
`telegram-send-message` (в т.ч. ответ с цитатой и эффектами), `telegram-edit-message`, `telegram-delete-message`, `telegram-forward-message`, `telegram-send-typing` («печатает…»), `telegram-translate-message`, `telegram-get-message-link`

## Отложенные сообщения
`telegram-send-scheduled` (создать отложенное), `telegram-get-scheduled` (список отложенных), `telegram-delete-scheduled` (удалить отложенное)

## Чтение и поиск
`telegram-list-chats`, `telegram-read-messages`, `telegram-search-messages` (по чату), `telegram-search-global` (по всем чатам сразу), `telegram-search-chats`, `telegram-get-unread`, `telegram-get-unread-mentions`, `telegram-get-unread-reactions`, `telegram-mark-as-read`, `telegram-get-replies`, `telegram-get-saved-dialogs` (Избранное)

`telegram-search-messages` ищет не только по тексту: `fromUser` — автор (ID, `@username` или `me`), `topicId` — тема форума, `pinned: true` — закреплённые. Условия складываются, `query` тогда можно не указывать. Продолжить поиск — `offsetId` из ответа.

Служебные сообщения при чтении и поиске подписаны: `[event: joined]`, `[event: left]`, `[event: removed …]`, `[event: pinned #12]`; с `raw: true` это поле `event`.

## Черновики
`telegram-save-draft`, `telegram-get-drafts`, `telegram-clear-drafts`

## Медиа и файлы
`telegram-send-file` (с `parseMode` для оформленной подписи), `telegram-send-album` (2–10 фото/видео), `telegram-download-media`, `telegram-prepare-media-caption`, `telegram-edit-media-caption`, `telegram-replace-message-media`, `telegram-get-profile-photo`, `telegram-get-web-preview`

`telegram-download-media` пишет файл на машину, где работает MCP-сервер. Без `downloadPath` файл ложится в папку скачиваний рядом с сессией и хранится трое суток, а ответ подсказывает, как его забрать. С `inline: true` картинка до 3,5 МБ приходит прямо в ответе.

## Голос и видео
`telegram-send-voice` (голосовое), `telegram-send-video-note` (кружок), `telegram-transcribe-audio` *(Premium)* — расшифровка голосовых, `telegram-get-transcription`, `telegram-rate-transcription`

## Ещё отправка
`telegram-send-location` (геопозиция, в т.ч. live), `telegram-send-venue`, `telegram-send-contact`, `telegram-send-dice` (🎲🎯🎰🏀⚽🎳)

## Реакции
В `telegram-send-reaction` кастомный эмодзи задаётся строкой `custom:<document_id>` — в том же виде его возвращает чтение реакций. Нужен Telegram Premium либо чат, где эта реакция разрешена.

`telegram-send-reaction`, `telegram-get-reactions`, `telegram-set-default-reaction`, `telegram-get-top-reactions`, `telegram-get-recent-reactions`, `telegram-send-paid-reaction` (⭐), `telegram-get-paid-reaction-privacy`, `telegram-toggle-paid-reaction-privacy`, `telegram-set-chat-reactions`

## Опросы
`telegram-create-poll`, `telegram-vote-poll`, `telegram-get-poll-results`, `telegram-get-poll-voters`, `telegram-close-poll`

## Стикеры
`telegram-send-sticker`, `telegram-get-installed-stickers`, `telegram-get-recent-stickers`, `telegram-get-sticker-set`, `telegram-search-sticker-sets`

## Группы и каналы — управление
`telegram-create-group`, `telegram-edit-group`, `telegram-invite-to-group`, `telegram-join-chat`, `telegram-leave-group`, `telegram-kick-user`, `telegram-ban-user`, `telegram-restrict-user`, `telegram-unban-user`, `telegram-set-admin`, `telegram-remove-admin`, `telegram-get-my-role`, `telegram-get-chat-permissions`, `telegram-set-chat-permissions`, `telegram-delete-user-messages`, `telegram-set-slow-mode`, `telegram-get-admin-log`, `telegram-approve-join-request`, `telegram-toggle-channel-signatures`, `telegram-toggle-anti-spam`, `telegram-toggle-forum-mode`, `telegram-toggle-prehistory-hidden`

`telegram-restrict-user` ограничивает одного участника супергруппы на срок: он остаётся в группе и читает, но не может писать и слать медиа. Срок обязателен: `30m`, `2h`, `7d`, `1d 12h` (от 1 минуты до 365 дней) либо `forever`. Параметр `deny` задаёт, что именно запретить: например, `["sendMedia"]` — только медиа, `["sendPlain"]` — только текст. Реакции запрещаются отдельно: `sendReactions`. Новое ограничение заменяет прежнее. Снять досрочно — `telegram-unban-user`, участника он не исключает. В обычных группах и каналах ограничение одного участника недоступно, админа ограничить нельзя.

`telegram-set-admin` без `rights` выдаёт полный набор прав, кроме `addAdmins` и `anonymous`. С `rights` — только перечисленные: `["deleteMessages"]` назначит помощника, который может лишь удалять сообщения. Для уже назначенного админа вызов заменяет права, а не добавляет к ним; ответ показывает прежний и итоговый набор. Если не передать `title`, при заданном `rights` прежний титул сохраняется, без `rights` — стирается. Выдать можно только то, что есть у самого аккаунта: при отказе ошибка назовёт недостающие права.

`telegram-ban-user` принимает необязательный `duration` в том же виде; без него бан бессрочный. Вечный бан срочным не заменяется: сначала `telegram-unban-user`. `telegram-get-chat-members` показывает ограниченного как `[restricted until <время UTC>]` или `[restricted forever]`, забаненного — как `[banned]`.

`telegram-set-chat-permissions` меняет права всех, кроме админов: `sendPlain` — текст, `sendPhotos`, `sendVideos`, `sendRoundvideos`, `sendAudios`, `sendVoices`, `sendDocs` — отдельные виды файлов, есть и `sendReactions`, `manageTopics`, `editRank`. `sendMessages: true` открывает только текст, `sendMessages: false` закрывает все сообщения и медиа, `sendMedia` управляет всеми файлами сразу. Не названное не меняется. Если в закрытой группе открыть что-то одно, например `sendPhotos: true`, остальное останется закрытым. Ответ показывает, что было запрещено до и после. Посмотреть права, ничего не меняя, — `telegram-get-chat-permissions`.

`telegram-delete-user-messages` необратимо удаляет у всех всё, что один человек написал в супергруппе. Без `confirm: true` это просмотр: группа, человек и число найденных сообщений, ничего не удаляется. Человек задаётся ID или `@username`, имя не подойдёт. Админы и создатель получают отказ. Реакции удаляются только с `reactions: true`. Самого человека инструмент не исключает и не ограничивает. Если за один вызов всё удалить не удалось, ответ скажет повторить его.

Инструменты, которые меняют участников, админов и права группы (`kick`, `ban`, `restrict`, `unban`, `set-admin`, `remove-admin`, `set-chat-permissions`, `delete-user-messages`), не угадывают группу по части названия. Подойдут ID, `@username`, ссылка или точное название, если его носит ровно один чат; иначе придёт отказ со списком похожих. Username без `@` считается названием: пишите `@mygroup`, а не `mygroup`. В ответе всегда есть настоящее название и ID группы.

## Информация о чатах
`telegram-get-chat-info`, `telegram-get-chat-members`, `telegram-check-member` (один человек в группе), `telegram-get-message-read-participants` (кто прочитал), `telegram-get-outbox-read-date` (когда прочитали вас)

`telegram-get-chat-members` только с `chatId` и `limit` отдаёт недавно активных, не больше 200. Весь список: `offset: 0`, затем значение из строки `Next page: offset=…` в конце ответа; там же общее число. `search` ищет по имени и username, `filter` — `admins`, `bots`, `restricted` (ограничены, но в группе) или `banned` (удалены и заблокированы). Два последних списка Telegram показывает только админам.

## Темы форумов (топики)
`telegram-list-topics`, `telegram-read-topic-messages`, `telegram-create-topic`, `telegram-edit-topic`, `telegram-delete-topic`, `telegram-pin-topic` (Starter), `telegram-reorder-pinned-topics` (Starter)

## Папки чатов
`telegram-get-chat-folders`, `telegram-create-folder`, `telegram-edit-folder`, `telegram-delete-folder`, `telegram-reorder-folders`, `telegram-get-suggested-folders`, `telegram-toggle-folder-tags`

## Настройки чатов
`telegram-mute-chat`, `telegram-archive-chat`, `telegram-pin-chat`, `telegram-mark-dialog-unread`, `telegram-pin-message`, `telegram-unpin-message`, `telegram-set-auto-delete`

## Инвайт-ссылки
`telegram-create-invite-link`, `telegram-get-invite-links`, `telegram-revoke-invite-link`

## Контакты
`telegram-get-contacts`, `telegram-add-contact`, `telegram-get-contact-requests`

## Модерация
`telegram-block-user`, `telegram-unblock-user`, `telegram-report-spam`

## Профиль и аккаунт
`telegram-get-profile`, `telegram-update-profile`, `telegram-set-profile-photo`, `telegram-delete-profile-photo`, `telegram-set-emoji-status` *(Premium)*, `telegram-list-emoji-statuses`, `telegram-clear-recent-emoji-statuses`, `telegram-set-profile-color` *(Premium)*, `telegram-set-birthday`, `telegram-set-personal-channel`, `telegram-get-sessions` (активные устройства), `telegram-terminate-session`, `telegram-set-privacy`, `telegram-get-global-privacy-settings`, `telegram-set-global-privacy-settings`

## Истории (Stories)
Чтение: `telegram-get-all-stories`, `telegram-get-peer-stories`, `telegram-get-stories-by-id`, `telegram-get-story-views`, `telegram-read-stories`.
Публикация: `telegram-send-story`, `telegram-edit-story`, `telegram-delete-stories`, `telegram-react-to-story`, `telegram-export-story-link`, `telegram-toggle-story-pinned`, `telegram-toggle-story-pinned-to-top`, `telegram-activate-stealth-mode` *(Premium)*, `telegram-get-stories-archive`, `telegram-report-story`

## Каналы: комментарии и статистика
`telegram-get-discussion-message`, `telegram-get-groups-for-discussion`, `telegram-get-broadcast-stats` (статистика канала), `telegram-get-megagroup-stats` (статистика супергруппы)

## Буст-система
`telegram-get-my-boosts`, `telegram-get-boosts-status`, `telegram-get-boosts-list`

## Telegram Business
`telegram-get-business-chat-links`, `telegram-create-business-chat-link`, `telegram-edit-business-chat-link`, `telegram-delete-business-chat-link`, `telegram-resolve-business-chat-link`, `telegram-set-business-hours`, `telegram-set-business-location`, `telegram-set-business-greeting`, `telegram-set-business-away`, `telegram-set-business-intro`

## Инлайн-боты и кнопки
`telegram-inline-query` (запрос к @боту), `telegram-inline-query-send`, `telegram-press-button` (нажать кнопку под сообщением), `telegram-get-message-buttons`

## Реальное время (обновления)
`telegram-get-state`, `telegram-get-updates`, `telegram-get-channel-updates`

## Telegram Mini Apps (Starter)

MTProto: `telegram-list-mini-apps`, `telegram-get-mini-app-info`, `telegram-open-mini-app`, `telegram-prolong-mini-app`. Локальный UI: `telegram-miniapp-read`, `telegram-miniapp-click`, `telegram-miniapp-fill`, `telegram-miniapp-screenshot`, `telegram-miniapp-close`. Для browser UI требуется доступный Chromium; Playwright package не гарантирует, что браузер установлен. При необходимости пользователь может отдельно выполнить `npx playwright install chromium`; установщик эту загрузку не запускает.

## Прочее
`telegram-get-fact-check`, `telegram-edit-fact-check`, `telegram-delete-fact-check`, `telegram-get-saved-music`

## Опциональные (выключены по умолчанию)

Включаются переменными окружения в `~/.telegram-mcp/telegram.env`:

| Добавить строку | Что откроется |
|-----------------|---------------|
| `MCP_TELEGRAM_ENABLE_GROUP_CALLS=1` | информация о групповых звонках и участниках |
| `MCP_TELEGRAM_ENABLE_STARS=1` | баланс Stars, транзакции, подписки, звёздные подарки |
| `MCP_TELEGRAM_ENABLE_QUICK_REPLIES=1` | быстрые ответы Telegram Business |

После изменения `telegram.env` перезапустите подключённый MCP-клиент. Все три группы вместе дают 200 инструментов.

Фактические имена и схемы закреплены в `tests/fixtures/runtime-tools-standard.json` и `tests/fixtures/runtime-tools-all-opt-in.json`; smoke проверка сверяет с ними MCP tools/list. Обычный doctor проверяет каталог без авторизации, а `doctor.mjs --status` вызывает авторизованный read-only `telegram-status`. Подробно: [проверка установки](07-verify.md).
