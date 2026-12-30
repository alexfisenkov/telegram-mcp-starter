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
const GUARDED_ARGS = { "telegram-ban-user": "duration", "telegram-set-admin": "rights" };
const GUARD_SUFFIX = "#m33";
export function toOwnerToolName(tool, args) {
    const guarded = Object.hasOwn(GUARDED_ARGS, tool) && args?.[GUARDED_ARGS[tool]] !== undefined;
    return guarded ? tool + GUARD_SUFFIX : tool;
}
export function fromOwnerToolName(name) {
    const tool = name.endsWith(GUARD_SUFFIX) ? name.slice(0, -GUARD_SUFFIX.length) : name;
    return Object.hasOwn(GUARDED_ARGS, tool) ? tool : name;
}
export function explainOwnerError(tool, message) {
    if (!message.startsWith("Unknown tool: "))
        return message;
    const what = message.endsWith(GUARD_SUFFIX) ? `the "${GUARDED_ARGS[tool]}" parameter of ${tool}` : tool;
    return `The process that owns the Telegram session is older than this client and does not support ${what}. Nothing was changed. Restart the session owner (the background service or the first MCP client), then reconnect this client and repeat.`;
}
