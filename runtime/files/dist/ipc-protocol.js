/** Encode a message as newline-delimited JSON */
export function encodeMessage(msg) {
    return `${JSON.stringify(msg)}\n`;
}
/** Parse newline-delimited JSON messages from a buffer, returns parsed messages + leftover */
export function parseMessages(buf) {
    const lines = buf.split("\n");
    const remaining = lines.pop() ?? "";
    const messages = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed)
            continue;
        try {
            const parsed = JSON.parse(trimmed);
            if (isIpcMessage(parsed))
                messages.push(parsed);
        }
        catch {
            // Skip malformed lines
        }
    }
    return { messages, remaining };
}
function isIpcMessage(m) {
    if (!m || typeof m !== "object" || typeof m.type !== "string" || typeof m.id !== "string")
        return false;
    return (m.type === "tool" ||
        m.type === "tool_response" ||
        // Telegram MCP Starter (M8): промежуточный прогресс долгих операций
        m.type === "tool_progress" ||
        // Telegram MCP Starter (A11): отмена вызова, ещё стоящего в очереди мастера
        m.type === "tool_cancel" ||
        m.type === "login_start" ||
        m.type === "login_qr" ||
        m.type === "login_done");
}
// Telegram MCP Starter (M33): an owner started before the update ignores arguments it does not know, so a timed ban would
// become permanent and a narrow set of admin rights a full one, both reported as success. Calls carrying
// such arguments travel under a name only an updated owner understands; an old one refuses them untouched.
// Telegram MCP Starter (M34): each generation of parameters has its own suffix, so an M33 owner refuses the M34 ones.
const GUARDED_ARGS = {
    "telegram-ban-user": ["#m33", "duration"],
    "telegram-set-admin": ["#m33", "rights"],
    "telegram-get-chat-members": ["#m34", "offset", "search", "filter"],
    "telegram-search-messages": ["#m34", "fromUser", "topicId", "pinned", "offsetId"],
    "telegram-set-chat-permissions": ["#m34", "sendPlain", "sendPhotos", "sendVideos", "sendRoundvideos", "sendAudios", "sendVoices", "sendDocs", "sendGames", "sendReactions", "manageTopics", "editRank"],
};
export function toOwnerToolName(tool, args) {
    if (!Object.hasOwn(GUARDED_ARGS, tool))
        return tool;
    const [suffix, ...names] = GUARDED_ARGS[tool];
    return names.some((name) => args?.[name] !== undefined) ? tool + suffix : tool;
}
export function fromOwnerToolName(name) {
    const tool = name.split("#")[0];
    return Object.hasOwn(GUARDED_ARGS, tool) && name === tool + GUARDED_ARGS[tool][0] ? tool : name;
}
export function explainOwnerError(tool, message) {
    if (!message.startsWith("Unknown tool: "))
        return message;
    const names = Object.hasOwn(GUARDED_ARGS, tool) && message.endsWith(GUARDED_ARGS[tool][0]) ? GUARDED_ARGS[tool].slice(1) : [];
    const what = names.length > 0 ? `the ${names.map((name) => `"${name}"`).join(", ")} parameter${names.length > 1 ? "s" : ""} of ${tool}` : tool;
    return `The process that owns the Telegram session is older than this client and does not support ${what}. Nothing was changed. Restart the session owner (the background service or the first MCP client), then reconnect this client and repeat.`;
}
