import { z } from "zod";
import { ADMIN_RIGHTS, moderationDeadline, RESTRICT_FLAGS } from "../telegram-helpers.js"; // Telegram MCP Starter (M33)
import { DESTRUCTIVE, fail, ok, READ_ONLY, requireConnection, sanitize, WRITE } from "./shared.js";
// Telegram MCP Starter (M33): what was really changed, whatever form of the chat was passed in.
const chatLine = (chat) => `Chat: ${chat.chatName} (${chat.chatId})`;
const REWRITTEN_NOTE = "Telegram first stored it as permanent; the term was written once more";
export function registerChatTools(server, telegram) {
    server.registerTool("telegram-list-chats", {
        description: "List Telegram chats with unread counts, type indicators, and contact status",
        inputSchema: {
            limit: z.number().default(20).describe("Number of chats to return"),
            offsetDate: z.number().optional().describe("Unix timestamp offset for pagination"),
            filterType: z
                .enum(["private", "group", "channel", "contact_requests"])
                .optional()
                .describe("Filter by chat type. 'contact_requests' shows only private chats from non-contacts"),
        },
        annotations: READ_ONLY,
    }, async ({ limit, offsetDate, filterType }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const dialogs = await telegram.getDialogs(limit, offsetDate, filterType);
            const text = dialogs
                .map((d) => {
                const prefix = d.type === "group" ? "G" : d.type === "channel" ? "C" : "P";
                const botTag = d.isBot ? " [bot]" : "";
                const contactTag = d.type === "private" && d.isContact === false ? " [not in contacts]" : "";
                const unread = d.unreadCount > 0 ? ` [${d.unreadCount} unread]` : "";
                return `${prefix} ${d.name} (${d.id})${botTag}${contactTag}${unread}`;
            })
                .join("\n");
            return ok(text || "No chats");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-search-chats", {
        description: "Search for Telegram chats, users, or channels by name or username. Returns description and member count",
        inputSchema: {
            query: z.string().describe("Search query (name or username)"),
            limit: z.number().default(10).describe("Max results"),
        },
        annotations: READ_ONLY,
    }, async ({ query, limit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const results = await telegram.searchChats(query, limit);
            const text = results
                .map((c) => `${c.type === "group" ? "G" : c.type === "channel" ? "C" : "P"} ${c.name}${c.username ? ` (@${c.username})` : ""} (${c.id})${c.membersCount ? ` [${c.membersCount} members]` : ""}${c.description ? ` — ${c.description.split("\n")[0].slice(0, 100)}` : ""}`)
                .join("\n");
            return ok(text || "No results");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-chat-info", {
        description: "Get detailed info about a Telegram chat including name, type, members, description, and forum status",
        inputSchema: { chatId: z.string().describe("Chat ID or username") },
        annotations: READ_ONLY,
    }, async ({ chatId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const info = await telegram.getChatInfo(chatId);
            const lines = [
                `Name: ${info.name}`,
                `ID: ${info.id}`,
                `Type: ${info.type}`,
                ...(info.forum ? ["Forum: yes"] : []),
                ...(info.username ? [`Username: @${info.username}`] : []),
                ...(info.description ? [`Description: ${info.description}`] : []),
                ...(info.membersCount != null ? [`Members: ${info.membersCount}`] : []),
            ];
            return ok(lines.join("\n"));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-chat-members", {
        description: "Get members of a Telegram group or channel",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            limit: z.number().default(50).describe("Number of members to return"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, limit }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const members = await telegram.getChatMembers(chatId, limit);
            const text = members
                .map((m) => {
                const role = m.role !== "member" ? ` [${m.role}]` : "";
                return `${m.name}${m.username ? ` (@${m.username})` : ""} (${m.id})${role}`;
            })
                .join("\n");
            return ok(text || "No members found");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-my-role", {
        description: "Get the current user's role in a chat (creator, admin, or member)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.getMyRole(chatId);
            return ok(`Role: ${result.role}\nChat: ${result.chatName} (${result.chatId})`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-create-group", {
        description: "Create a new Telegram group or supergroup",
        inputSchema: {
            title: z.string().describe("Group name"),
            users: z.array(z.string()).describe("Usernames or IDs to invite"),
            supergroup: z.boolean().default(false).describe("Create as supergroup (supports >200 members, admin features)"),
            forum: z.boolean().default(false).describe("Enable topics (requires supergroup)"),
            description: z.string().optional().describe("Group description"),
        },
        annotations: WRITE,
    }, async ({ title, users, supergroup, forum, description }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.createGroup({ title, users, supergroup, forum, description });
            const lines = [
                `Created ${result.type}: ${result.title}`,
                `ID: ${result.id}`,
                ...(result.inviteLink ? [`Invite link: ${result.inviteLink}`] : []),
                ...(result.missingInvitees?.length
                    ? [
                        `Not added (${result.missingInvitees.length}): ${result.missingInvitees.join(", ")} — ` +
                            "their privacy settings block invites from you. Send them the invite link instead.",
                    ]
                    : []),
            ];
            return ok(lines.join("\n"));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-join-chat", {
        description: "Join a Telegram group or channel by username or invite link",
        inputSchema: {
            target: z.string().describe("Username (@group), link (t.me/group), or invite link (t.me/+xxx)"),
        },
        annotations: WRITE,
    }, async ({ target }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.joinChat(target);
            return ok(`Joined ${result.type}: ${result.title} (ID: ${result.id})`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-leave-group", {
        description: "Leave a Telegram group or channel",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
        },
        annotations: WRITE,
    }, async ({ chatId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.leaveGroup(chatId);
            return ok(`Left chat ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-invite-to-group", {
        description: "Invite users to a Telegram group or channel",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            users: z.array(z.string()).describe("Usernames or IDs to invite"),
        },
        annotations: WRITE,
    }, async ({ chatId, users }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.inviteToGroup(chatId, users);
            const lines = [];
            if (result.invited.length > 0)
                lines.push(`Invited: ${result.invited.join(", ")}`);
            if (result.failed.length > 0)
                lines.push(`Failed: ${result.failed.join(", ")}`);
            return ok(lines.join("\n") || "No users processed");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-kick-user", {
        description: "Kick a user from a Telegram group (removes without permanent ban)",
        inputSchema: {
            chatId: z.string().describe("Chat ID, @username, t.me link, or the exact title (refused unless exactly one chat has it)"),
            userId: z.string().describe("User ID or username to kick"),
        },
        annotations: WRITE,
    }, async ({ chatId, userId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const chat = await telegram.kickUser(chatId, userId);
            return ok(`Kicked ${userId} from ${chatId}\n${chatLine(chat)}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-ban-user", {
        description: "Ban a user from a supergroup or channel: removes them and blocks rejoining. Permanent until unbanned unless duration is given. To silence someone but keep them in the group, use telegram-restrict-user",
        inputSchema: {
            chatId: z.string().describe("Chat ID, @username, t.me link, or the exact title (refused unless exactly one chat has it)"),
            userId: z.string().describe("User ID or username to ban"),
            duration: z // Telegram MCP Starter (M33)
                .string()
                .optional()
                .describe('Ban length: "30m", "2h", "7d", "1d 12h" (1 minute to 365 days) or "forever". Omit for a permanent ban. A user already banned forever is refused: unban first. When it ends the user may rejoin but is not re-added'),
        },
        annotations: WRITE,
    }, async ({ chatId, userId, duration }, extra) => {
        const deadline = moderationDeadline(extra?.deadline); // Telegram MCP Starter (M33): counted before the connection check
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.banUser(chatId, userId, duration, deadline);
            const term = duration === undefined ? "" : result.until === "forever" ? " forever" : ` until ${result.until} (UTC)`;
            return ok([
                `Banned ${userId} from ${chatId}${term}`,
                chatLine(result),
                ...(result.replaced ? [`Replaced an earlier ${result.replaced}`] : []),
                ...(result.rewritten ? [REWRITTEN_NOTE] : []),
                ...(result.warning ? [`Warning: ${result.warning}`] : []),
            ].join("\n"));
        }
        catch (e) {
            return fail(e);
        }
    });
    // Telegram MCP Starter (M33): mute one member; the inverse is telegram-unban-user.
    server.registerTool("telegram-restrict-user", {
        description: "Restrict (mute) ONE member of a supergroup for a given time. They stay in the group and keep reading, but by default cannot send messages or any media. Replaces an earlier restriction of the same user. Admins, basic groups and channels are refused. Lift early with telegram-unban-user (it does not remove the member)",
        inputSchema: {
            chatId: z.string().describe("Chat ID, @username, t.me link, or the exact title (refused unless exactly one chat has it)"),
            userId: z.string().describe("User ID or username to restrict"),
            duration: z.string().describe('Required: "30m", "2h", "7d", "1d 12h" (1 minute to 365 days) or "forever"'),
            deny: z
                .array(z.enum(RESTRICT_FLAGS))
                .min(1)
                .optional()
                .describe("What to deny. Default: sendMessages = all messages and media. sendPlain = text only, sendMedia = all photos, videos, audio, voice and files. Reactions are denied only if sendReactions is listed"),
        },
        annotations: WRITE,
    }, async ({ chatId, userId, duration, deny }, extra) => {
        const deadline = moderationDeadline(extra?.deadline); // Telegram MCP Starter (M33): counted before the connection check
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const r = await telegram.restrictUser(chatId, userId, duration, deny, deadline);
            const lines = [
                `Restricted: ${r.userName}${r.username ? ` (@${r.username})` : ""} (${r.userId})`,
                chatLine(r),
                `Denied: ${r.denied.includes("sendMessages") ? ["all messages and media", ...r.denied.filter((flag) => !/^(send(?!Reactions)|embed)/.test(flag))].join(", ") : r.denied.join(", ")}`,
                `Until: ${r.until}${r.until === "forever" ? "" : " (UTC)"}`,
                ...(r.inGroup === undefined ? [] : [r.inGroup ? "Still in the group, can read" : "Not in the group now; the restriction applies if they join"]),
                ...(r.replaced ? [`Replaced an earlier restriction (its end: ${r.replaced})`] : []),
                ...(r.rewritten ? [REWRITTEN_NOTE] : []),
                r.warning ? `Warning: ${r.warning}` : "Verified: Telegram reports this state",
            ];
            return ok(lines.join("\n"));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-unban-user", {
        description: "Unban a user in a supergroup or channel, or lift a telegram-restrict-user restriction early. A restricted member stays in the group; a banned one may rejoin but is not re-added",
        inputSchema: {
            chatId: z.string().describe("Chat ID, @username, t.me link, or the exact title (refused unless exactly one chat has it)"),
            userId: z.string().describe("User ID or username to unban"),
        },
        annotations: WRITE,
    }, async ({ chatId, userId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const chat = await telegram.unbanUser(chatId, userId);
            return ok(`Unbanned ${userId} in ${chatId}\n${chatLine(chat)}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-edit-group", {
        description: "Edit a group's title, description, or photo",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            title: z.string().optional().describe("New group title"),
            description: z.string().optional().describe("New group description (supergroups only)"),
            photoPath: z.string().optional().describe("Absolute path to new group photo image file"),
        },
        annotations: WRITE,
    }, async ({ chatId, title, description, photoPath }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.editGroup(chatId, { title, description, photoPath });
            const changed = [title && "title", description != null && "description", photoPath && "photo"].filter(Boolean);
            return ok(`Updated ${changed.join(", ")} for ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-set-admin", {
        description: "Promote a user to admin in a supergroup or channel. Without rights: full permissions except addAdmins and anonymous. With rights: only the listed ones. Calling it for an existing admin REPLACES their rights, it does not add to them. This account can grant only rights it holds itself",
        inputSchema: {
            chatId: z.string().describe("Chat ID, @username, t.me link, or the exact title (refused unless exactly one chat has it)"),
            userId: z.string().describe("User ID or username to promote"),
            title: z.string().optional().describe("Custom admin title. If omitted: kept when rights is given, otherwise cleared"),
            rights: z // Telegram MCP Starter (M33)
                .array(z.enum(ADMIN_RIGHTS))
                .min(1)
                .optional()
                .describe('Exact set of rights to grant, e.g. ["deleteMessages"]. addAdmins and anonymous are granted only if listed here'),
        },
        annotations: WRITE,
    }, async ({ chatId, userId, title, rights }, extra) => {
        const deadline = moderationDeadline(extra?.deadline); // Telegram MCP Starter (M33): counted before the connection check
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const result = await telegram.setAdmin(chatId, userId, { title, ...(rights && { rights }) }, deadline);
            return ok([
                `Promoted ${userId} to admin in ${chatId}${title ? ` (${title})` : ""}`,
                chatLine(result),
                ...(result.rights ? [`Admin rights now: ${result.rights.join(", ") || "none"}`] : []),
                ...(result.previous ? [`Replaced previous rights: ${result.previous.join(", ") || "none"}`] : []),
                ...(result.warning ? [`Warning: ${result.warning}`] : []),
            ].join("\n"));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-archive-chat", {
        description: "Archive or unarchive a Telegram dialog (moves to/from the Archive folder)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            archive: z.boolean().describe("true to archive, false to unarchive"),
        },
        annotations: WRITE,
    }, async ({ chatId, archive }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.archiveChat(chatId, archive);
            return ok(`${archive ? "Archived" : "Unarchived"} ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-pin-chat", {
        description: "Pin or unpin a Telegram dialog in the dialog list",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            pin: z.boolean().describe("true to pin, false to unpin"),
        },
        annotations: WRITE,
    }, async ({ chatId, pin }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.pinDialog(chatId, pin);
            return ok(`${pin ? "Pinned" : "Unpinned"} ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-mark-dialog-unread", {
        description: "Mark a Telegram dialog as unread (or clear the unread mark)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            unread: z.boolean().describe("true to mark as unread, false to clear the mark"),
        },
        annotations: WRITE,
    }, async ({ chatId, unread }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.markDialogUnread(chatId, unread);
            return ok(`Marked ${chatId} as ${unread ? "unread" : "read"}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-admin-log", {
        description: "Get the admin action log (recent event history) of a supergroup or channel. Includes bans, edits, pins, and role changes",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username (supergroup or channel)"),
            limit: z.number().int().min(1).max(100).default(20).describe("Number of events to return (1-100)"),
            q: z.string().optional().describe("Optional text filter for events"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, limit, q }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const events = await telegram.getAdminLog(chatId, limit, q);
            const text = events
                .map((e) => {
                const details = e.details ? ` — ${e.details}` : "";
                return `[#${e.id}] [${e.date}] ${e.userName}: ${e.action}${details}`;
            })
                .join("\n");
            return ok(text || "No admin log events");
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-remove-admin", {
        description: "Remove admin rights from a user in a supergroup or channel",
        inputSchema: {
            chatId: z.string().describe("Chat ID, @username, t.me link, or the exact title (refused unless exactly one chat has it)"),
            userId: z.string().describe("User ID or username to demote"),
        },
        annotations: WRITE,
    }, async ({ chatId, userId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const chat = await telegram.removeAdmin(chatId, userId);
            return ok(`Removed admin rights from ${userId} in ${chatId}\n${chatLine(chat)}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-set-chat-permissions", {
        description: "Set the default permissions for all non-admin members of a group, supergroup, or channel. Omitted flags keep their current state; true = allowed, false = denied",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username"),
            sendMessages: z.boolean().optional().describe("Allow sending text messages"),
            sendMedia: z.boolean().optional().describe("Allow sending photos/videos/documents"),
            sendStickers: z.boolean().optional().describe("Allow sending stickers"),
            sendGifs: z.boolean().optional().describe("Allow sending GIFs"),
            sendPolls: z.boolean().optional().describe("Allow sending polls"),
            sendInline: z.boolean().optional().describe("Allow inline bot usage"),
            embedLinks: z.boolean().optional().describe("Allow link previews"),
            changeInfo: z.boolean().optional().describe("Allow changing chat info (title, photo, description)"),
            inviteUsers: z.boolean().optional().describe("Allow inviting new members"),
            pinMessages: z.boolean().optional().describe("Allow pinning messages"),
        },
        annotations: DESTRUCTIVE,
    }, async ({ chatId, ...permissions }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.setChatPermissions(chatId, permissions);
            const changed = Object.entries(permissions)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => `${k}=${v ? "allow" : "deny"}`);
            return ok(changed.length > 0
                ? `Updated default permissions for ${chatId}: ${changed.join(", ")}`
                : `No permission changes for ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-set-slow-mode", {
        description: "Set slow mode for a supergroup (minimum interval between messages per user). Allowed values: 0, 10, 30, 60, 300, 900, 3600 seconds (0 disables slow mode)",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username (supergroup)"),
            seconds: z
                .union([
                z.literal(0),
                z.literal(10),
                z.literal(30),
                z.literal(60),
                z.literal(300),
                z.literal(900),
                z.literal(3600),
            ])
                .describe("Interval in seconds: 0 (off), 10, 30, 60, 300, 900, or 3600"),
        },
        annotations: WRITE,
    }, async ({ chatId, seconds }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.setSlowMode(chatId, seconds);
            return ok(seconds === 0 ? `Disabled slow mode in ${chatId}` : `Set slow mode to ${seconds}s in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-toggle-channel-signatures", {
        description: "Enable or disable author signatures on broadcast channel posts. Channel admin required; not supported for supergroups",
        inputSchema: {
            chatId: z.string().describe("Channel ID or username"),
            enabled: z.boolean().describe("true to enable author signatures, false to disable"),
        },
        annotations: WRITE,
    }, async ({ chatId, enabled }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.toggleChannelSignatures(chatId, enabled);
            return ok(JSON.stringify({ ok: true, signaturesEnabled: enabled }));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-toggle-anti-spam", {
        description: "Enable or disable aggressive anti-spam filtering in a supergroup. Supergroup only (not broadcast channels); requires admin with ban_users permission",
        inputSchema: {
            chatId: z.string().describe("Supergroup ID or username"),
            enabled: z.boolean().describe("true to enable aggressive anti-spam, false to disable"),
        },
        annotations: WRITE,
    }, async ({ chatId, enabled }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.toggleAntiSpam(chatId, enabled);
            return ok(`${enabled ? "Enabled" : "Disabled"} aggressive anti-spam in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-toggle-forum-mode", {
        description: "Enable or disable forum/topics mode in a supergroup. Supergroup only; requires creator or admin. " +
            "WARNING: disabling removes ALL existing topics — pass confirm=true to proceed with disable",
        inputSchema: {
            chatId: z.string().describe("Supergroup ID or username"),
            enabled: z.boolean().describe("true to enable forum mode, false to disable"),
            confirm: z
                .boolean()
                .optional()
                .describe("Must be true when disabling (enabled=false) — disabling deletes all existing topics"),
        },
        annotations: DESTRUCTIVE,
    }, async ({ chatId, enabled, confirm }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        if (!enabled && confirm !== true) {
            return fail(new Error("Disabling forum mode deletes all existing topics. Pass confirm=true to proceed with this destructive action."));
        }
        try {
            await telegram.toggleForumMode(chatId, enabled);
            return ok(`${enabled ? "Enabled" : "Disabled"} forum mode in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-toggle-prehistory-hidden", {
        description: "Toggle pre-history visibility for new members in a supergroup. When hidden=true, new joiners cannot see messages posted before they joined. Supergroup only; requires admin",
        inputSchema: {
            chatId: z.string().describe("Supergroup ID or username"),
            hidden: z.boolean().describe("true to hide prior history from new members, false to make it visible"),
        },
        annotations: WRITE,
    }, async ({ chatId, hidden }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.togglePrehistoryHidden(chatId, hidden);
            return ok(`${hidden ? "Hid" : "Revealed"} prehistory for new members in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-approve-join-request", {
        description: "Approve or deny a pending join request for a supergroup or channel (basic groups are not supported). Admin with invite_users permission required",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username where the join request is pending"),
            userId: z.string().describe("User ID or username of the requesting user"),
            approved: z.boolean().describe("true to approve the join request, false to deny"),
        },
        annotations: WRITE,
    }, async ({ chatId, userId, approved }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.approveChatJoinRequest(chatId, userId, approved);
            return ok(`${approved ? "Approved" : "Denied"} join request from ${userId} in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-create-topic", {
        description: "Create a new forum topic in a forum-enabled supergroup",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username of the forum supergroup"),
            title: z.string().describe("Topic title"),
            iconColor: z
                .union([
                z.literal(7322096),
                z.literal(16766590),
                z.literal(13338331),
                z.literal(9367192),
                z.literal(16749490),
                z.literal(16225862),
            ])
                .optional()
                .describe("Optional icon color (one of 7322096, 16766590, 13338331, 9367192, 16749490, 16225862)"),
            iconEmojiId: z
                .string()
                .regex(/^\d+$/, "iconEmojiId must be a numeric string")
                .optional()
                .describe("Optional custom emoji document ID for the icon (numeric string)"),
        },
        annotations: WRITE,
    }, async ({ chatId, title, iconColor, iconEmojiId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const topic = await telegram.createForumTopic(chatId, title, iconColor, iconEmojiId);
            return ok(`Created topic "${topic.title}" (id=${topic.id}) in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-edit-topic", {
        description: "Edit a forum topic — rename, change icon emoji, open/close, or show/hide",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username of the forum supergroup"),
            topicId: z.number().describe("Topic ID (get from telegram-list-topics)"),
            title: z.string().optional().describe("New topic title"),
            iconEmojiId: z
                .string()
                .regex(/^\d+$/, "iconEmojiId must be a numeric string")
                .optional()
                .describe("New custom emoji document ID for the icon (numeric string)"),
            closed: z.boolean().optional().describe("Close (true) or reopen (false) the topic"),
            hidden: z.boolean().optional().describe("Hide (true) or show (false) the General topic"),
        },
        annotations: WRITE,
    }, async ({ chatId, topicId, title, iconEmojiId, closed, hidden }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.editForumTopic(chatId, topicId, { title, iconEmojiId, closed, hidden });
            const changes = [];
            if (title !== undefined)
                changes.push(`title="${title}"`);
            if (iconEmojiId !== undefined)
                changes.push(`iconEmojiId=${iconEmojiId}`);
            if (closed !== undefined)
                changes.push(closed ? "closed" : "reopened");
            if (hidden !== undefined)
                changes.push(hidden ? "hidden" : "shown");
            return ok(sanitize(changes.length > 0
                ? `Updated topic ${topicId} in ${chatId}: ${changes.join(", ")}`
                : `No changes for topic ${topicId} in ${chatId}`));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-broadcast-stats", {
        description: "Get broadcast channel statistics: followers, views/shares/reactions per post & story, notification percent, recent post interactions. Broadcast channels only (use telegram-get-megagroup-stats for supergroups). Admin rights required; some channels may require Telegram Premium to expose stats",
        inputSchema: {
            chatId: z.string().describe("Broadcast channel ID or username"),
            includeGraphs: z
                .boolean()
                .default(false)
                .describe("Include raw graph data for each series (growth, followers, interactions, etc.). Default false — returns only aggregate numbers + metadata"),
            dark: z.boolean().default(false).describe("Prefer dark-theme palette when Telegram renders graphs"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, includeGraphs, dark }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const stats = await telegram.getBroadcastStats(chatId, { dark, includeGraphs });
            return ok(JSON.stringify(stats));
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-get-megagroup-stats", {
        description: "Get supergroup statistics: members, messages, viewers, posters (current vs previous period), top posters/admins/inviters. Supergroups only (use telegram-get-broadcast-stats for broadcast channels). Admin rights required. Telegram rate-limits this endpoint to roughly 1 request per 30 minutes per channel — expect FLOOD_WAIT on rapid repeat calls",
        inputSchema: {
            chatId: z.string().describe("Supergroup ID or username"),
            includeGraphs: z
                .boolean()
                .default(false)
                .describe("Include raw graph data for each series (growth, members, messages, actions, top hours, weekdays, etc.). Default false — returns only aggregate numbers + top lists"),
            dark: z.boolean().default(false).describe("Prefer dark-theme palette when Telegram renders graphs"),
        },
        annotations: READ_ONLY,
    }, async ({ chatId, includeGraphs, dark }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            const stats = await telegram.getMegagroupStats(chatId, { dark, includeGraphs });
            return ok(JSON.stringify(stats));
        }
        catch (e) {
            return fail(e);
        }
    });
    // Telegram MCP Starter (M14): закрепить/открепить тему форума и задать порядок
    // закреплённых. Апстрим этого не умеет — темы создаются и правятся, а
    // закрепление приходилось делать руками в приложении.
    server.registerTool("telegram-pin-topic", {
        description: "Pin or unpin a forum topic in a supergroup with Topics enabled. Newly pinned topics go to the top of the pinned list — use telegram-reorder-pinned-topics to set an exact order",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username of the forum supergroup"),
            topicId: z.number().describe("Topic ID (get from telegram-list-topics)"),
            pinned: z.boolean().default(true).describe("true — pin the topic, false — unpin it"),
        },
        annotations: WRITE,
    }, async ({ chatId, topicId, pinned }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.pinForumTopic(chatId, topicId, pinned);
            return ok(`${pinned ? "Pinned" : "Unpinned"} topic ${topicId} in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-reorder-pinned-topics", {
        description: "Set the order of pinned forum topics, top to bottom. Pass topic IDs already pinned; with force=true every pinned topic missing from the list gets unpinned",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username of the forum supergroup"),
            order: z.array(z.number()).describe("Topic IDs in the desired order, topmost first"),
            force: z
                .boolean()
                .default(false)
                .describe("true — unpin every pinned topic that is not in `order`"),
        },
        annotations: WRITE,
    }, async ({ chatId, order, force }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.reorderPinnedForumTopics(chatId, order, force);
            return ok(`Pinned topics of ${chatId} reordered: ${order.join(", ")}${force ? " (others unpinned)" : ""}`);
        }
        catch (e) {
            return fail(e);
        }
    });
    server.registerTool("telegram-delete-topic", {
        description: "Delete a forum topic and all its message history",
        inputSchema: {
            chatId: z.string().describe("Chat ID or username of the forum supergroup"),
            topicId: z.number().describe("Topic ID to delete"),
        },
        annotations: DESTRUCTIVE,
    }, async ({ chatId, topicId }) => {
        const err = await requireConnection(telegram);
        if (err)
            return fail(new Error(err));
        try {
            await telegram.deleteForumTopic(chatId, topicId);
            return ok(`Deleted topic ${topicId} in ${chatId}`);
        }
        catch (e) {
            return fail(e);
        }
    });
}
