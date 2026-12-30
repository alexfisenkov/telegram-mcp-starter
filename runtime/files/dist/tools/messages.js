import { z } from "zod";
import { checkMessageLength, DESTRUCTIVE, fail, formatReactions, ok, READ_ONLY, requireConnection, sanitize, sanitizeInputText, WRITE, } from "./shared.js";
// Telegram MCP Starter (R4): «[rich]» после текста — сообщение собрано из Rich-блоков (markdown);
// в raw: true — поля rich, richBlocks, richMentions, richMedia, richPartial.
// Telegram MCP Starter (R4b): «[rich, неполное]» — сервер прислал часть, дотянуть не вышло;
// число медиа Rich — чтобы было видно, что в сообщении есть файлы вне message.media.
function fisRichMark(m) {
    if (!m?.rich)
        return "";
    const media = (m.richMedia?.photos?.length ?? 0) + (m.richMedia?.documents?.length ?? 0);
    return ` [rich${m.richPartial ? ", неполное" : ""}${media ? `, медиа ${media}` : ""}]${fisRichMediaMarks(m)}`;
}
// Telegram MCP Starter (R5): «[rich-медиа <i> <вид>(: имя)]» на каждый файл Rich —
// i сквозной (фото, затем документы), тот же, что richIndex у telegram-download-media;
// The media kind follows mimeType. Stable per-file indices let consumers download
// files outside message.media using richIndex. Escape brackets and line breaks.
function fisRichMediaMarks(m) {
    const photos = m?.richMedia?.photos ?? [];
    const docs = m?.richMedia?.documents ?? [];
    const out = photos.map((_, i) => ` [rich-медиа ${i} photo]`);
    docs.forEach((d, j) => {
        const mime = String(d?.mimeType ?? "");
        const kind = /^video\//.test(mime) ? "video" : /^audio\//.test(mime) ? "audio" : "document";
        const name = d?.fileName ? String(d.fileName).replace(/[\]\[\r\n]+/g, " ").replace(/\s+/g, " ").trim() : "";
        out.push(` [rich-медиа ${photos.length + j} ${kind}${name ? `: ${name}` : ""}]`);
    });
    return out.join("");
}
// Telegram MCP Starter (M34): «[event: …]» у служебного сообщения, у которого текст всегда пуст.
function fisEventMark(m) {
    if (!m?.event)
        return "";
    const { type, users, messageId, title, closed } = m.event;
    const clean = (value) => String(value).replace(/[\]\[\r\n]+/g, " ").trim();
    const parts = [
        type.replaceAll("_", " "),
        ...(users ? [users.map((u) => u.name ? `${clean(u.name)} (${u.id})` : u.id).join(", ")] : []),
        ...(messageId ? [`#${messageId}`] : []),
        ...(title ? [`"${clean(title)}"`] : []),
        ...(closed === undefined ? [] : [closed ? "closed" : "reopened"]),
    ];
    return `[event: ${parts.join(" ")}]`;
}
/** Curated text for a bot callback answer (messages.GetBotCallbackAnswer).
 * Replaces a raw JSON dump of {alert,hasUrl,nativeUi,message,url,cacheTime}. */
function renderCallbackAnswer(a) {
    const lines = [];
    if (a.message)
        lines.push(a.alert ? `alert: ${a.message}` : `message: ${a.message}`);
    if (a.url)
        lines.push(`url: ${a.url}`);
    if (a.nativeUi)
        lines.push("opensNativeUi: true");
    if (lines.length === 0)
        lines.push("Button pressed — no response from the bot.");
    return lines.join("\n");
}
export function registerMessageTools(server, telegram) {
    server.registerTool("telegram-send-message", {
        // Telegram MCP Starter (M18): distinguish MTProto entities from Telegram Rich blocks.
        description: "Send a Telegram text message. parseMode html/md creates classic inline entities (bold, links, quotes), not Rich Message blocks. For Rich Message blocks (headings, lists, tables) set rich=md|html instead of parseMode (Telegram MCP Starter R6); editing a Rich message later still requires the Telegram Web Rich editor. For in-flow links use an HTML <a href>.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username (e.g. @username or numeric ID)"),
            text: z.string().transform(sanitizeInputText).describe("Message text"),
            replyTo: z.number().optional().describe("Message ID to reply to"),
            parseMode: z.enum(["md", "html"]).optional().describe("Classic MTProto entities: md or html. This is not Bot API sendRichMessage; h1/p/ul/li/tg-button-row won't become Rich blocks."),
            topicId: z.number().optional().describe("Forum topic ID to send message into (for groups with Topics enabled)"),
            quoteText: z
                .string()
                .transform(sanitizeInputText)
                .optional()
                .describe("Optional excerpt from the replied-to message to show as a quote above your reply. " +
                "Requires `replyTo` to be set. Must be a verbatim substring of the original message text."),
            effect: z
                .string()
                .regex(/^\d{1,19}$/)
                .optional()
                .describe("Optional message effect ID (numeric string, up to 19 digits). Premium animated effect attached to the message."),
            // Telegram MCP Starter (R6): Rich-сообщение (слой 228) — блоки разбирает сервер Telegram.
            rich: z.enum(["md", "html"]).optional().describe("Telegram MCP Starter (R6): send a Telegram Rich Message instead of classic text — Telegram's server parses `text` as Markdown (md) or HTML (html) into blocks: headings, lists, tables, quotes. Plain text only; cannot be combined with parseMode, quoteText or effect."),
        },
        annotations: WRITE,
    }, async ({ chatId, text, replyTo, parseMode, topicId, quoteText, effect, rich }) => {
        // Апстрим 1.41.6: длину проверяем до отправки. У Rich (R6) разметку, как у parseMode,
        // разбирает Telegram — исходник длиннее итога, решение оставляем серверу.
        const tooLong = checkMessageLength(text, parseMode ?? rich);
        if (tooLong)
            return fail(new Error(tooLong));
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const extra = quoteText || effect || rich ? { quoteText, effect, rich } : undefined;  // Telegram MCP Starter (R6): rich
            const result = await telegram.sendMessage(chatId, text, replyTo, parseMode, topicId, extra);
            const dest = topicId ? `topic ${topicId} in ${chatId}` : chatId;
            const messageId = result?.id;
            const idInfo = messageId ? ` [#${messageId}]` : "";
            return ok(`Message sent to ${dest}${idInfo}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-read-messages", {
        description: "Read recent messages from a Telegram chat with sender names, dates, media info, and reactions. Service messages have no text and carry [event: joined], [event: left], [event: pinned #ID] and so on (raw: the event field)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            limit: z.number().default(10).describe("Number of messages to return"),
            offsetId: z.number().optional().describe("Message ID to start from (for pagination)"),
            minDate: z.number().optional().describe("Unix timestamp: only messages after this date"),
            maxDate: z.number().optional().describe("Unix timestamp: only messages before this date"),
            // Telegram MCP Starter: сырой режим — отдать сообщения JSON'ом со ВСЕМИ полями
            // (replyToMsgId, quoteText, fwdFrom, editDate, entities, senderId, views…).
            // Текстовая строка их теряет, а replyTo — жёсткий факт связи «ответ на
            // вопрос»: задним числом из архива не восстановить, писать надо сразу.
            raw: z.boolean().optional().describe("Telegram MCP Starter: return full message objects as JSON instead of formatted text"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, limit, offsetId, minDate, maxDate, raw }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const messages = await telegram.getMessages(chatId, limit, offsetId, minDate, maxDate);
            if (raw)
                return ok(JSON.stringify(messages));
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] ${m.sender}: ${m.text}${fisEventMark(m)}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}${formatReactions(m.reactions)}`)
                .join("\n\n");
            return ok(text || "No messages");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-search-messages", {
        description: "Search messages in a specific Telegram chat by text, author, forum topic, or pinned only; conditions combine. At least one of query, fromUser, topicId, pinned is required",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            query: z.string().optional().describe("Search text. May be omitted when another condition is given"),
            limit: z.number().default(20).describe("Max results"),
            minDate: z.number().optional().describe("Unix timestamp: only messages after this date"),
            maxDate: z.number().optional().describe("Unix timestamp: only messages before this date"),
            // Telegram MCP Starter (M34)
            fromUser: z.string().optional().describe('Only messages of this person: user ID, @username, or "me"'),
            topicId: z.number().int().positive().optional().describe("Only this forum topic (ID from telegram-list-topics)"),
            pinned: z.boolean().optional().describe("true: only pinned messages"),
            offsetId: z.number().int().positive().optional().describe("Continue from this message ID; the previous answer gives it"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, query, limit, minDate, maxDate, fromUser, topicId, pinned, offsetId }) => {
        if (query === undefined && fromUser === undefined && topicId === undefined && !pinned)
            return fail(new Error("Nothing to search for: give query, fromUser, topicId or pinned"));
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const narrowed = fromUser !== undefined || topicId !== undefined || pinned !== undefined || offsetId !== undefined;
            const messages = await telegram.searchMessages(chatId, query, limit, minDate, maxDate, narrowed ? { fromUser, topicId, pinned, offsetId } : undefined);
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] ${m.sender}: ${m.text}${fisEventMark(m)}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}${formatReactions(m.reactions)}`)
                .join("\n\n");
            // Telegram MCP Starter (M34): the count and the next page only for the new conditions, the old answer is unchanged.
            const page = narrowed ? `\n\nFound in total: ${messages.total ?? "unknown"}.${messages.nextOffsetId ? ` Next page: offsetId=${messages.nextOffsetId}` : ""}` : "";
            return ok(`${text || "No messages found"}${page}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-search-global", {
        description: "Search messages globally across all public Telegram chats and channels",
        inputSchema: {
            query: z.string().describe("Search text"),
            limit: z.number().default(20).describe("Max results"),
            minDate: z.number().optional().describe("Unix timestamp: only messages after this date"),
            maxDate: z.number().optional().describe("Unix timestamp: only messages before this date"),
        },
        annotations: READ_ONLY,
    }, async ({ query, limit, minDate, maxDate }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const messages = await telegram.searchGlobal(query, limit, minDate, maxDate);
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] [${m.chat.type === "channel" ? "C" : m.chat.type === "group" ? "G" : "P"} ${m.chat.name}${m.chat.username ? ` @${m.chat.username}` : ""}] ${m.sender}: ${m.text}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}${formatReactions(m.reactions)}`)
                .join("\n\n");
            return ok(text || "No messages found");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-edit-message", {
        // Telegram MCP Starter (M18): edit has no parseMode and may replace formatting.
        description: "Edit a previously sent message as text. This tool has no parseMode or Rich blocks; editing a formatted message may remove its formatting. Use the Telegram Web Rich editor to preserve or change Rich layout, then read back.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageId: z.number().describe("ID of the message to edit"),
            text: z.string().describe("New message text"),
        },
        annotations: WRITE,
    }, async ({ chatId, messageId, text }) => {
        // telegram-edit-message takes no parseMode, so the text is sent verbatim and its raw
        // length is exactly what Telegram measures.
        const tooLong = checkMessageLength(text);
        if (tooLong)
            return fail(new Error(tooLong));
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.editMessage(chatId, messageId, text);
            return ok(`Message ${messageId} edited in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-delete-message", {
        description: "Delete messages in a Telegram chat",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageIds: z.array(z.number()).describe("Array of message IDs to delete"),
        },
        annotations: DESTRUCTIVE,
    }, async ({ chatId, messageIds }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.deleteMessages(chatId, messageIds);
            return ok(`Deleted ${messageIds.length} message(s) in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-forward-message", {
        description: "Forward messages between Telegram chats",
        inputSchema: {
            fromChatId: z.string().describe("Source chat ID or username"),
            toChatId: z.string().describe("Destination chat ID or username"),
            messageIds: z.array(z.number()).describe("Array of message IDs to forward"),
        },
        annotations: WRITE,
    }, async ({ fromChatId, toChatId, messageIds }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.forwardMessage(fromChatId, toChatId, messageIds);
            return ok(`Forwarded ${messageIds.length} message(s) from ${fromChatId} to ${toChatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-unread", {
        description: "Get chats with unread messages. Forums show per-topic unread breakdown",
        inputSchema: {
            limit: z.number().default(20).describe("Number of unread chats to return"),
        },
        annotations: READ_ONLY,
    }, async ({ limit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const dialogs = await telegram.getUnreadDialogs(limit);
            const text = dialogs
                .map((d) => {
                const prefix = d.type === "group" ? "G" : d.type === "channel" ? "C" : "P";
                const botTag = d.isBot ? " [bot]" : "";
                const contactTag = d.type === "private" && d.isContact === false ? " [not in contacts]" : "";
                const forumTag = d.forum ? " [forum]" : "";
                let line = `${prefix} ${d.name} (${d.id})${botTag}${contactTag}${forumTag} [${d.unreadCount} unread]`;
                if (d.topics && d.topics.length > 0) {
                    const topicLines = d.topics.map((t) => `  # ${t.title} [${t.unreadCount} unread]`);
                    line += `\n${topicLines.join("\n")}`;
                }
                return line;
            })
                .join("\n");
            return ok(text || "No unread chats");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-scheduled", {
        description: "List scheduled messages in a Telegram chat",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const messages = await telegram.getScheduledMessages(chatId);
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] ${m.text}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}`)
                .join("\n\n");
            return ok(text || "No scheduled messages");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-delete-scheduled", {
        description: "Delete scheduled messages in a Telegram chat",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageIds: z
                .array(z.number().int().positive())
                .min(1)
                .max(100)
                .describe("Array of scheduled message IDs to delete (1-100)"),
        },
        annotations: DESTRUCTIVE,
    }, async ({ chatId, messageIds }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.deleteScheduledMessages(chatId, messageIds);
            return ok(`Deleted ${messageIds.length} scheduled message(s) in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-replies", {
        description: "Get replies/comments under a Telegram channel post or discussion message",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username (channel or linked discussion group)"),
            messageId: z.number().describe("ID of the message whose replies to fetch"),
            limit: z.number().default(20).describe("Number of replies to return"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId, limit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const messages = await telegram.getReplies(chatId, messageId, limit);
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] ${m.sender}: ${m.text}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}${formatReactions(m.reactions)}`)
                .join("\n\n");
            return ok(text || "No replies");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-message-link", {
        description: "Get a t.me link to a specific message in a Telegram channel or supergroup",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username (channel or supergroup)"),
            messageId: z.number().describe("ID of the message to link to"),
            thread: z.boolean().default(false).describe("Link to the message thread instead of the message itself"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId, thread }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const link = await telegram.getMessageLink(chatId, messageId, thread);
            return ok(link);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-unread-mentions", {
        description: "Get unread @mentions addressed to you in a Telegram chat. Marks all mentions as read on the server when all unread mentions fit within the requested limit.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            limit: z.number().default(20).describe("Max number of mentions to return"),
        },
        annotations: WRITE,
    }, async ({ chatId, limit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const messages = await telegram.getUnreadMentions(chatId, limit);
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] ${m.sender}: ${m.text}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}${formatReactions(m.reactions)}`)
                .join("\n\n");
            return ok(text || "No unread mentions");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-unread-reactions", {
        description: "Get messages with unread reactions on your posts in a Telegram chat. Marks all reactions as read on the server when all unread reactions fit within the requested limit.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            limit: z.number().default(20).describe("Max number of messages to return"),
        },
        annotations: WRITE,
    }, async ({ chatId, limit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const messages = await telegram.getUnreadReactions(chatId, limit);
            const text = messages
                .map((m) => `[#${m.id}] [${m.date}] ${m.sender}: ${m.text}${fisRichMark(m)}${m.media ? ` [${m.media.type}${m.media.fileName ? `: ${m.media.fileName}` : ""}]` : ""}${formatReactions(m.reactions)}`)
                .join("\n\n");
            return ok(text || "No unread reactions");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-translate-message", {
        description: "Translate one or more Telegram messages to a target language (requires Telegram Premium). Consumes account translation quota.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageIds: z
                .array(z.number().int().positive())
                .min(1)
                .max(100)
                .describe("Array of message IDs to translate (1-100)"),
            toLang: z
                .string()
                .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
                .describe("ISO 639-1 (e.g. 'en', 'ru') or locale (e.g. 'en-US')"),
        },
        annotations: WRITE,
    }, async ({ chatId, messageIds, toLang }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const translations = await telegram.translateText(chatId, messageIds, toLang);
            const text = translations.length === messageIds.length
                ? translations.map((t, i) => `[#${messageIds[i]}] ${t}`).join("\n\n")
                : translations.join("\n\n");
            return ok(text || "No translations");
        }
        catch (e) {
            const msg = e.message ?? "";
            if (/PREMIUM|PAYMENT_REQUIRED|TRANSLATE_REQ/i.test(msg)) {
                return fail(new Error("Message translation requires Telegram Premium on this account"));
            }
            return fail(e);
        }
    });
    server.registerTool("telegram-send-typing", {
        description: "Send a typing/upload indicator to a Telegram chat (or cancel it)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            action: z
                .enum(["typing", "upload_photo", "upload_document", "cancel"])
                .default("typing")
                .describe("Typing action to broadcast"),
        },
        annotations: WRITE,
    }, async ({ chatId, action }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.sendTyping(chatId, action);
            return ok(`Typing indicator (${action}) sent to ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-mark-as-read", {
        description: "Mark a Telegram chat as read",
        inputSchema: { chatId: z.string().describe("Chat ID or username") },
        annotations: WRITE,
    }, async ({ chatId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.markAsRead(chatId);
            return ok(`Marked ${chatId} as read`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-inline-query", {
        description: "Query an inline bot (like @gif, @bing) in a chat context and return the compact result list. Returns queryId, cacheTime, and results[{id,type,title?,description?,url?}]. The queryId is typically valid for ~60s and can be passed to telegram-inline-query-send to deliver a chosen result. Bot must be a real bot account",
        inputSchema: {
            bot: z.string().describe("Inline bot username (e.g. @gif) or numeric user ID"),
            chatId: z.string().describe("Chat ID or username providing context for the inline query"),
            query: z.string().describe("Query text the bot should resolve (may be empty string)"),
            offset: z
                .string()
                .optional()
                .describe("Pagination offset returned by a previous call as nextOffset (empty string on first call)"),
        },
        annotations: READ_ONLY,
    }, async ({ bot, chatId, query, offset }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const res = await telegram.getInlineBotResults(bot, chatId, query, offset);
            return ok(JSON.stringify(res));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-inline-query-send", {
        description: "Send an inline bot result to a chat by queryId + resultId (as returned by telegram-inline-query). The queryId is valid for ~60s after the original query, so call this soon after telegram-inline-query. Returns the sent messageId (0 if not extractable from the update).",
        inputSchema: {
            chatId: z.string().describe("Target chat ID or username to send the result into"),
            queryId: z
                .string()
                .regex(/^\d+$/, "queryId must be a numeric string")
                .describe("queryId from a prior telegram-inline-query call (valid ~60s)"),
            resultId: z.string().describe("id of the chosen result from telegram-inline-query results[]"),
            replyTo: z.number().optional().describe("Message ID to reply to"),
            silent: z.boolean().optional().describe("Send without notification"),
            hideVia: z.boolean().optional().describe("Hide the 'via @bot' label on the sent message"),
            clearDraft: z.boolean().optional().describe("Clear the chat draft after sending"),
        },
        annotations: WRITE,
    }, async ({ chatId, queryId, resultId, replyTo, silent, hideVia, clearDraft }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const { messageId } = await telegram.sendInlineBotResult(chatId, queryId, resultId, {
                replyTo,
                silent,
                hideVia,
                clearDraft,
            });
            const idInfo = messageId ? ` [#${messageId}]` : "";
            return ok(`Inline result ${resultId} sent to ${chatId}${idInfo}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-message-buttons", {
        description: "List the inline/reply keyboard buttons on a Telegram message with their (row, col) indices, type (e.g. KeyboardButtonCallback, KeyboardButtonUrl), label and type-specific fields (callback data as base64, url, switchQuery, userId, copyText, etc). Helper for telegram-press-button — call this first to discover indices and filter by type before pressing. Returns markupType='none' and empty buttons when the message has no keyboard",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username where the message lives"),
            messageId: z.number().describe("Message ID whose keyboard to inspect"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getMessageButtons(chatId, messageId);
            return ok(JSON.stringify(result));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-press-button", {
        description: "Press an inline keyboard callback button on a message. Identify the button by (row, column) from its replyMarkup, or pass raw callback_data as base64. URL, switch-inline, game and 2FA-password buttons are rejected with a clear error. Returns the bot's callback answer: {alert?, hasUrl?, nativeUi?, message?, url?, cacheTime}",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username where the message lives"),
            messageId: z.number().describe("Message ID whose inline button to press"),
            row: z
                .number()
                .int()
                .nonnegative()
                .optional()
                .describe("Button row index (0-based) — required unless data is provided"),
            column: z
                .number()
                .int()
                .nonnegative()
                .optional()
                .describe("Button column index (0-based) — required unless data is provided"),
            data: z.string().optional().describe("Raw callback_data as base64 string (escape hatch — prefer row/column)"),
        },
        annotations: WRITE,
    }, async ({ chatId, messageId, row, column, data }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        const hasIndex = row !== undefined && column !== undefined;
        if (!hasIndex && data === undefined) {
            return fail(new Error("Provide either both row+column, or data (base64 callback_data)"));
        }
        if (hasIndex && data !== undefined) {
            return fail(new Error("Provide either row+column OR data, not both"));
        }
        try {
            const answer = await telegram.pressButton(chatId, messageId, {
                buttonIndex: hasIndex ? { row: row, column: column } : undefined,
                data,
            });
            return ok(sanitize(renderCallbackAnswer(answer)));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-state", {
        description: "Initialize the polling cursor by fetching the current Telegram updates state {pts, qts, date, seq, unreadCount}. Call once before telegram-get-updates; then persist {pts, qts, date} in your agent state and feed them into telegram-get-updates. The MCP server does NOT store the cursor — you do.",
        inputSchema: {},
        annotations: READ_ONLY,
    }, async () => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const state = await telegram.getUpdatesState();
            return ok(JSON.stringify(state));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-updates", {
        description: "Fetch new messages, deleted messages, and other updates since a previously-known {pts, qts, date} cursor (from telegram-get-state or a prior call). Returns compact newMessages[], deletedMessageIds[], otherUpdates[] (className only), and the new cursor state. isFinal=false means more updates are queued — call again with the returned state. If Telegram reports the gap is too long, a fallback hint is returned suggesting to resync via telegram-read-messages per chat. Cursor is stateless — the agent must persist {pts, qts, date} between calls.",
        inputSchema: {
            pts: z.number().int().describe("Last known pts (from telegram-get-state or prior telegram-get-updates)"),
            qts: z.number().int().describe("Last known qts (secret-chat / encrypted stream cursor; 0 if unknown)"),
            date: z.number().int().describe("Last known date (unix seconds from prior state)"),
            ptsLimit: z
                .number()
                .int()
                .positive()
                .max(1000)
                .optional()
                .describe("Max updates per batch (default 100, capped at 1000)"),
            ptsTotalLimit: z
                .number()
                .int()
                .positive()
                .max(1000)
                .optional()
                .describe("Max total updates across paginated slices (default 1000, capped at 1000)"),
        },
        annotations: READ_ONLY,
    }, async ({ pts, qts, date, ptsLimit, ptsTotalLimit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const diff = await telegram.getUpdates({ pts, qts, date, ptsLimit, ptsTotalLimit });
            return ok(JSON.stringify(diff));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-channel-updates", {
        description: "Fetch new messages and updates for a single channel/supergroup since a known per-channel pts cursor. Separate from the global cursor used by telegram-get-updates. Returns compact newMessages[], otherUpdates[], and new {pts, isFinal, timeout?}. If the channel gap is too long, Telegram returns a dialog snapshot — this tool forwards it and hints to resync via telegram-read-messages. Cursor is stateless — the agent stores pts.",
        inputSchema: {
            chatId: z.string().describe("Channel or supergroup ID or username"),
            pts: z.number().int().describe("Last known per-channel pts"),
            limit: z.number().int().positive().optional().describe("Max updates per batch (default 100)"),
            force: z
                .boolean()
                .optional()
                .describe("Force request updates even if the client hasn't processed previous ones (rarely needed)"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, pts, limit, force }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const diff = await telegram.getChannelUpdates(chatId, { pts, limit, force });
            return ok(JSON.stringify(diff));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-discussion-message", {
        description: "For a channel post with comments enabled, returns the linked discussion-group info: discussionGroupId, discussionMsgId, unreadCount, readInboxMaxId, readOutboxMaxId, topMessage. Use discussionGroupId + discussionMsgId with telegram-send-message (replyTo=discussionMsgId) to post a comment.",
        inputSchema: {
            chatId: z.string().describe("Channel ID or @username that contains the post"),
            messageId: z.number().int().positive().describe("ID of the channel post to get discussion info for"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getDiscussionMessage(chatId, messageId);
            return ok(JSON.stringify(result));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-groups-for-discussion", {
        description: "List groups that can be linked as a discussion group to a channel you admin. Helper for channel admins setting up comment threads.",
        inputSchema: {},
        annotations: READ_ONLY,
    }, async () => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getGroupsForDiscussion();
            return ok(JSON.stringify(result));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-message-read-participants", {
        description: "List who has read a message in a small group (≤100 members, ≤7 days old). Returns readers with userId, readAt timestamp. Does NOT work for channels or groups over 100 members (CHAT_TOO_BIG).",
        inputSchema: {
            chatId: z.string().describe("Group chat ID or @username"),
            messageId: z.number().int().positive().describe("ID of the message to check read status for"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getMessageReadParticipants(chatId, messageId);
            return ok(JSON.stringify(result));
        }
        catch (e) {
            return fail(e);
        }
    });
    // ─── Poll interaction ──────────────────────────────────────────────────────
    server.registerTool("telegram-vote-poll", {
        description: "Vote in a poll by option index (single or multi-choice). Empty array retracts vote.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageId: z.number().int().positive().describe("Message ID of the poll"),
            optionIndexes: z
                .array(z.number().int().min(0).max(9))
                .min(0)
                .max(10)
                .describe("Zero-based option indexes. Empty [] retracts vote."),
        },
        annotations: WRITE,
    }, async ({ chatId, messageId, optionIndexes }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.sendPollVote(chatId, messageId, optionIndexes);
            if (optionIndexes.length === 0) {
                return ok(`Retracted vote from poll #${messageId}`);
            }
            return ok(`Voted in poll #${messageId}: option(s) ${result.chosenLabels.join(", ")} | Total: ${result.totalVoters} voters`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-poll-results", {
        description: "Get aggregated poll results: vote counts, percentages, quiz answer status",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageId: z.number().int().positive().describe("Message ID of the poll"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getPollResults(chatId, messageId);
            return ok(JSON.stringify(result));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-poll-voters", {
        description: "List users who voted for specific poll options (public polls only, paginated)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageId: z.number().int().positive().describe("Message ID of the poll"),
            optionIndex: z
                .number()
                .int()
                .min(0)
                .max(9)
                .optional()
                .describe("Zero-based option index to filter by. Omit to get all voters"),
            limit: z.number().int().min(1).max(100).default(20).describe("Max voters to return"),
            offset: z.string().optional().describe("Pagination offset from previous call"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId, optionIndex, limit, offset }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getPollVoters(chatId, messageId, { optionIndex, limit, offset });
            return ok(JSON.stringify(result));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-close-poll", {
        description: "Close a poll permanently. This is a one-way operation — closed polls cannot be reopened.",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            messageId: z.number().int().positive().describe("Message ID of the poll to close"),
        },
        annotations: WRITE,
    }, async ({ chatId, messageId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.closePoll(chatId, messageId);
            return ok(`Closed poll #${messageId} (final: ${result.totalVoters} voters)`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-outbox-read-date", {
        description: "Get when your recipient read your outgoing message in a private chat. Returns null/Not read yet if unread. Errors if the other side disabled read receipts (YOUR_PRIVACY_RESTRICTED / USER_PRIVACY_RESTRICTED).",
        inputSchema: {
            chatId: z.string().describe("Private chat ID or @username of the recipient"),
            messageId: z.number().int().positive().describe("ID of your outgoing message"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, messageId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getOutboxReadDate(chatId, messageId);
            return ok(result.readAt ? `Read at ${result.readAt}` : "Not read yet");
        }
        catch (e) {
            return fail(e);
        }
    });
}
