const axios = require('axios');
const dotenv = require('dotenv');
const config = require('../config');

dotenv.config();

// ─── Validation ──────────────────────────────────────────────────────────────

if (!process.env.INTERCOM_ACCESS_TOKEN) {
    throw new Error('INTERCOM_ACCESS_TOKEN environment variable is missing');
}

if (!process.env.INTERCOM_ADMIN_ID) {
    console.warn('⚠️  INTERCOM_ADMIN_ID is not set — replyToConversation() will be unavailable');
}

// ─── Shared Axios Client ─────────────────────────────────────────────────────

const client = axios.create({
    baseURL: 'https://api.intercom.io',
    headers: {
        Authorization: `Bearer ${process.env.INTERCOM_ACCESS_TOKEN}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Intercom-Version': '2.12',
    },
});

// ─── Markdown → HTML ─────────────────────────────────────────────────────────

/**
 * Convert a simple markdown string (from GPT output) to Intercom-friendly HTML.
 * Handles: bold, italic, numbered lists, bullet lists, and paragraphs.
 * @param {string} md - Markdown text
 * @returns {string} HTML string
 */
function markdownToHtml(md) {
    if (!md) return '';

    const lines = md.split('\n');
    const htmlParts = [];
    let inOl = false;
    let inUl = false;

    function closeList() {
        if (inOl) { htmlParts.push('</ol>'); inOl = false; }
        if (inUl) { htmlParts.push('</ul>'); inUl = false; }
    }

    for (const raw of lines) {
        const line = raw.trim();

        // Empty line → close any open list
        if (!line) {
            closeList();
            continue;
        }

        // Numbered list item: "1. text" or "1) text"
        const olMatch = line.match(/^\d+[.)]\s+(.*)/);
        if (olMatch) {
            if (!inOl) { closeList(); htmlParts.push('<ol>'); inOl = true; }
            htmlParts.push(`<li>${inlineFormat(olMatch[1])}</li>`);
            continue;
        }

        // Bullet list item: "- text" or "* text" (but not bold like **text**)
        const ulMatch = line.match(/^[-•]\s+(.*)/);
        if (ulMatch) {
            if (!inUl) { closeList(); htmlParts.push('<ul>'); inUl = true; }
            htmlParts.push(`<li>${inlineFormat(ulMatch[1])}</li>`);
            continue;
        }

        // Regular text → paragraph
        closeList();
        htmlParts.push(`<p>${inlineFormat(line)}</p>`);
    }
    closeList();

    return htmlParts.join('\n');
}

/**
 * Convert inline markdown formatting to HTML (bold, italic).
 */
function inlineFormat(text) {
    return text
        .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')   // **bold**
        .replace(/\*(.+?)\*/g, '<i>$1</i>');        // *italic*
}

// ─── Typing Placeholder Messages ─────────────────────────────────────────────

const TYPING_PLACEHOLDERS = config.messages.typingPlaceholders;

// ─── Placeholder Rate Limiting (max 2 per conversation per day) ─────────────

const MAX_PLACEHOLDERS_PER_DAY = config.messages.maxPlaceholdersPerDay;

/**
 * In-memory tracker: { "conversationId": { date: "YYYY-MM-DD", count: N } }
 * Resets naturally when the date changes or on server restart.
 */
const placeholderTracker = new Map();

/**
 * Get today's date string in YYYY-MM-DD format (UTC).
 */
function getTodayUTC() {
    return new Date().toISOString().slice(0, 10);
}

/**
 * Check whether we can still send a placeholder to this conversation today.
 * Returns true if under the daily limit, false otherwise.
 * @param {string} conversationId
 * @returns {boolean}
 */
function canSendPlaceholder(conversationId) {
    const today = getTodayUTC();
    const entry = placeholderTracker.get(conversationId);
    if (!entry || entry.date !== today) return true; // new day or first time
    return entry.count < MAX_PLACEHOLDERS_PER_DAY;
}

/**
 * Record that a placeholder was sent for this conversation today.
 * @param {string} conversationId
 */
function recordPlaceholderSent(conversationId) {
    const today = getTodayUTC();
    const entry = placeholderTracker.get(conversationId);
    if (!entry || entry.date !== today) {
        placeholderTracker.set(conversationId, { date: today, count: 1 });
    } else {
        entry.count += 1;
    }
}

/**
 * Periodically clean up stale entries (conversations from previous days).
 * Runs every 6 hours to prevent unbounded memory growth.
 */
setInterval(() => {
    const today = getTodayUTC();
    for (const [id, entry] of placeholderTracker) {
        if (entry.date !== today) placeholderTracker.delete(id);
    }
}, 6 * 60 * 60 * 1000);

/**
 * Pick a random funny placeholder and send it to the conversation.
 * Used to show the customer something is happening while the AI works.
 * Rate-limited to MAX_PLACEHOLDERS_PER_DAY (2) sends per conversation per day.
 * @param {string} conversationId
 * @returns {Promise<object|null>}
 */
async function sendTypingPlaceholder(conversationId) {
    const adminId = process.env.INTERCOM_ADMIN_ID;
    if (!adminId) {
        console.warn('⚠️  Cannot send typing placeholder: INTERCOM_ADMIN_ID is not set');
        return null;
    }

    if (!canSendPlaceholder(conversationId)) {
        console.log(`⏭️  Skipping typing placeholder for conversation ${conversationId} — already sent ${MAX_PLACEHOLDERS_PER_DAY} today`);
        return null;
    }

    const msg = TYPING_PLACEHOLDERS[Math.floor(Math.random() * TYPING_PLACEHOLDERS.length)];

    try {
        const response = await client.post(`/conversations/${conversationId}/reply`, {
            message_type: 'comment',
            type: 'admin',
            admin_id: adminId,
            body: `<p>${msg}</p>`,
        });
        recordPlaceholderSent(conversationId);
        console.log(`💬  Typing placeholder sent to conversation ${conversationId}: "${msg}"`);
        return response.data;
    } catch (error) {
        console.error(`⚠️  Failed to send typing placeholder for ${conversationId}:`, error.message);
        return null; // non-fatal — don't block the real reply
    }
}

// ─── Conversations ───────────────────────────────────────────────────────────

/**
 * Fetch a complete conversation from Intercom (HTML mode for image support).
 * @param {string} conversationId - The Intercom conversation ID
 * @returns {Promise<object>} The full conversation object
 */
async function fetchConversation(conversationId) {
    try {
        const response = await client.get(`/conversations/${conversationId}`);
        return response.data;
    } catch (error) {
        console.error('Error fetching conversation from Intercom:', error.message);
        throw error;
    }
}

/**
 * Build HTML article cards to append after a reply.
 * Each article renders as a bold title with description and "Read article →" link.
 * @param {Array<{title: string, url: string, description?: string}>} articles
 * @returns {string} HTML string with article cards
 */
function buildArticleCardsHtml(articles) {
    if (!articles || articles.length === 0) return '';

    const cards = articles.map(a => {
        const desc = a.description
            ? `${a.description} `
            : '';
        return `<p><b>📄 ${a.title}</b></p><p>${desc}<a href="${a.url}">Read article →</a></p>`;
    }).join('\n');

    return `\n<p>These articles might help:</p>\n${cards}`;
}

/**
 * Reply to a conversation as an admin.
 * Sends a visible comment to the customer with optional article cards appended.
 * @param {string} conversationId - The Intercom conversation ID
 * @param {string} body - The reply text (plain text or markdown from GPT)
 * @param {Array<{title: string, url: string, description?: string}>} [articles] - Optional matched articles to append as cards
 * @returns {Promise<object|null>} The updated conversation object, or null on failure
 */
async function replyToConversation(conversationId, body, articles = []) {
    const adminId = process.env.INTERCOM_ADMIN_ID;
    if (!adminId) {
        console.error('❌  Cannot reply: INTERCOM_ADMIN_ID is not set');
        return null;
    }

    // Convert markdown reply to HTML, then append article cards
    const replyHtml = body.startsWith('<') ? body : markdownToHtml(body);
    const articleCardsHtml = buildArticleCardsHtml(articles);
    const fullBody = replyHtml + articleCardsHtml;

    try {
        const response = await client.post(`/conversations/${conversationId}/reply`, {
            message_type: 'comment',
            type: 'admin',
            admin_id: adminId,
            body: fullBody,
        });
        console.log(`✅  Intercom reply sent to conversation ${conversationId}` +
            (articles.length ? ` with ${articles.length} article card(s)` : ''));
        return response.data;
    } catch (error) {
        console.error(`❌  Error replying to Intercom conversation ${conversationId}:`, error.message);
        return null;
    }
}

// ─── Conversation Assignment ─────────────────────────────────────────────────

/**
 * Assign a conversation to the bot's own admin ID.
 * Called before the AI starts working so the conversation is "claimed".
 * @param {string} conversationId
 * @returns {Promise<object|null>}
 */
async function assignConversation(conversationId) {
    const adminId = process.env.INTERCOM_ADMIN_ID;
    if (!adminId) {
        console.warn('⚠️  Cannot assign: INTERCOM_ADMIN_ID is not set');
        return null;
    }

    try {
        const response = await client.post(`/conversations/${conversationId}/parts`, {
            message_type: 'assignment',
            type: 'admin',
            admin_id: adminId,
            assignee_id: adminId,
            body: '',
        });
        console.log(`📌  Conversation ${conversationId} assigned to bot (admin ${adminId})`);
        return response.data;
    } catch (error) {
        console.error(`⚠️  Failed to assign conversation ${conversationId}:`, error.message);
        return null;
    }
}

/**
 * Unassign a conversation (move it back to the default inbox).
 * Called when the AI couldn't produce a reply and a human needs to take over.
 * @param {string} conversationId
 * @returns {Promise<object|null>}
 */
async function unassignConversation(conversationId) {
    const adminId = process.env.INTERCOM_ADMIN_ID;
    if (!adminId) {
        console.warn('⚠️  Cannot unassign: INTERCOM_ADMIN_ID is not set');
        return null;
    }

    try {
        const response = await client.post(`/conversations/${conversationId}/parts`, {
            message_type: 'assignment',
            type: 'admin',
            admin_id: adminId,
            assignee_id: '0',
            body: '',
        });
        console.log(`🔓  Conversation ${conversationId} unassigned (back to default inbox)`);
        return response.data;
    } catch (error) {
        console.error(`⚠️  Failed to unassign conversation ${conversationId}:`, error.message);
        return null;
    }
}

/**
 * Send an honest handoff message when the AI couldn't generate a reply.
 * Lets the customer know a human will take over.
 * @param {string} conversationId
 * @returns {Promise<object|null>}
 */
async function sendHandoffMessage(conversationId) {
    const adminId = process.env.INTERCOM_ADMIN_ID;
    if (!adminId) {
        console.warn('⚠️  Cannot send handoff message: INTERCOM_ADMIN_ID is not set');
        return null;
    }

    try {
        const response = await client.post(`/conversations/${conversationId}/reply`, {
            message_type: 'comment',
            type: 'admin',
            admin_id: adminId,
            body: `<p>${config.messages.handoffMessage}</p>`,
        });
        console.log(`🤝  Handoff message sent to conversation ${conversationId}`);
        return response.data;
    } catch (error) {
        console.error(`⚠️  Failed to send handoff message for ${conversationId}:`, error.message);
        return null;
    }
}

// ─── Admins ──────────────────────────────────────────────────────────────────

/**
 * List all admins in the Intercom workspace.
 * Useful for discovering admin IDs for configuration.
 * @returns {Promise<Array>} Array of admin objects
 */
async function listAdmins() {
    try {
        const response = await client.get('/admins');
        return response.data.admins || [];
    } catch (error) {
        console.error('Error listing Intercom admins:', error.message);
        throw error;
    }
}

module.exports = {
    fetchConversation,
    replyToConversation,
    sendTypingPlaceholder,
    assignConversation,
    unassignConversation,
    sendHandoffMessage,
    listAdmins,
};
