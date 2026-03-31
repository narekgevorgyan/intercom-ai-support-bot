const express = require('express');
const bodyParser = require('body-parser');
const crypto = require('crypto');
const dotenv = require('dotenv');
const { MongoClient } = require('mongodb');

let config;
try {
    config = require('./config');
} catch (err) {
    console.error('\n❌  Missing src/config.js\n');
    console.error('   Copy the sample config and customize it for your product:');
    console.error('   cp sample.config.js src/config.js\n');
    console.error('   See sample.config.js for documentation on all options.\n');
    process.exit(1);
}
const logger = require('./services/logger');
const { scheduleDailyAnalytics } = require('./services/analyticsScheduler');
const {
    extractMessages,
    generateSummaries,
    analyzeConversation
} = require('./services/conversation');
const {
    testSlackConnection,
    sendAiSuggestedReply,
    sendFeedbackResult,
    getConversationIdFromThread,
    getBotUserId,
} = require('./services/slack');
const { fetchConversation, replyToConversation, sendTypingPlaceholder, assignConversation, unassignConversation, sendHandoffMessage } = require('./services/intercom');
const articleSearch = require('./services/articleSearch');

// Load environment variables
dotenv.config();

const app = express();

// Parse JSON bodies — store raw body buffer for Intercom webhook signature verification
app.use(bodyParser.json({
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));

// External API routes
app.use('/api/v1', require('./routes/api'));

// MongoDB connection
const uri = process.env.MONGODB_URI;
let db;

// Build contact type lookup map from config
const contactTypeMap = new Map(config.contactTypes.map(ct => [ct.id, ct]));

// AI replies channel ID from config
const AI_REPLIES_CHANNEL_ID = config.slack.aiRepliesChannelId;

function buildSearchQuery(analysis) {
    return analysis.summary ? `[${analysis.contactType}] ${analysis.summary}` : null;
}

// Part types exclusive to Intercom's native workflow/Fin bot (our bot never creates these)
const WORKFLOW_PART_TYPES = new Set(['quick_reply', 'language_detection_details']);

/**
 * Detect whether Intercom's native workflow/Fin bot is actively handling a conversation.
 *
 * Returns true (skip) when:
 *   - The workflow is still running (no user messages after the last bot activity)
 *   - The user just clicked a workflow quick-reply button (short text matching a contact type label)
 *
 * Returns false (proceed) when:
 *   - No workflow indicators found at all
 *   - The workflow finished and the user sent a real follow-up message afterward
 *
 * @param {object} conversation - Full Intercom conversation object
 * @returns {boolean}
 */
function isNativeWorkflowActive(conversation) {
    const parts = conversation.conversation_parts?.conversation_parts || [];
    const hasWorkflow = parts.some(p => WORKFLOW_PART_TYPES.has(p.part_type));
    if (!hasWorkflow) return false;

    // Find the last meaningful bot activity timestamp after the workflow started.
    // Only count parts with a body (real messages) or workflow-specific types —
    // ignore system events like close, default_assignment, conversation_attribute_updated_by_admin
    // which have no body and would otherwise mask real user messages that follow.
    let lastBotActivityTs = 0;
    let workflowSeen = false;
    for (const part of parts) {
        if (WORKFLOW_PART_TYPES.has(part.part_type)) workflowSeen = true;
        if (workflowSeen && part.author?.type !== 'user'
            && (part.body || WORKFLOW_PART_TYPES.has(part.part_type))) {
            lastBotActivityTs = Math.max(lastBotActivityTs, Number(part.created_at) || 0);
        }
    }

    // Collect user messages that arrived AFTER the workflow bot's last activity
    const userMessagesAfterWorkflow = parts.filter(p =>
        p.author?.type === 'user'
        && p.body
        && (Number(p.created_at) || 0) > lastBotActivityTs
    );

    if (userMessagesAfterWorkflow.length === 0) {
        return true; // workflow is handling it or just finished — no new user input
    }

    // The user DID reply after the workflow, but it might just be a button click.
    // Workflow buttons typically match contact type labels ("Billing", "Sync Issue", etc.)
    const latest = userMessagesAfterWorkflow[userMessagesAfterWorkflow.length - 1];
    const text = (latest.body || '').replace(/<[^>]*>/g, '').trim();
    const knownLabels = config.contactTypes.map(ct => ct.label.toLowerCase());
    const isButtonClick = text.length < 50
        && (knownLabels.includes(text.toLowerCase())
            || text.toLowerCase() === 'other'
            || text.toLowerCase() === 'something else');

    if (isButtonClick) {
        return true; // user clicked a workflow button, not a real message
    }

    return false; // real user message after workflow — let our bot handle it
}

async function connectToDatabase() {
    try {
        const client = new MongoClient(uri);
        await client.connect();
        logger.info('Connected to MongoDB');
        db = client.db(config.database.name);
        return db;
    } catch (error) {
        logger.error('MongoDB connection error:', error);
        throw error;
    }
}

// Analyze and save conversation
async function analyzeAndSaveConversation(conversationId, conversation, db, options = {}) {
    // If this conversation was already handed off to a human, don't process it again.
    // This prevents the bot from jumping back in after escalation/handoff.
    const existing = await db.collection('conversations').findOne(
        { id: conversationId },
        { projection: { handedOffToHuman: 1, aiReplyTimestamps: 1 } }
    );
    if (existing?.handedOffToHuman) {
        logger.info(`⏭️  Conversation ${conversationId} was already handed off to a human — skipping`);
        return { skipped: true, reason: 'handed_off_to_human' };
    }

    let messages = extractMessages(conversation);

    // When debugging, strip trailing admin/bot messages so the AI sees the conversation
    // as if the last support reply hasn't been sent yet
    if (options.ignoreLastReply) {
        // Walk backwards and remove all consecutive admin/bot messages from the end
        while (messages.length > 0) {
            const last = messages[messages.length - 1];
            const authorType = last.author?.type;
            if (authorType === 'admin' || authorType === 'bot') {
                messages = messages.slice(0, -1);
            } else {
                break;
            }
        }
        logger.info(`🔧  ignoreLastReply: stripped trailing agent messages, ${messages.length} messages remain`);
    }

    // Check if a human agent (not the bot) has replied within the configured lookback window.
    // If so, a teammate is already handling this conversation — the bot should
    // not jump in, but we still analyze and save data for analytics.
    const botAdminId = process.env.INTERCOM_ADMIN_ID;
    const lookbackDays = config.behavior.humanAgentLookbackDays;
    const lookbackCutoff = Math.floor(Date.now() / 1000) - (lookbackDays * 24 * 60 * 60);
    const humanAgentActive = messages.some(msg => {
        if (msg.author?.type !== 'admin') return false;
        if (String(msg.author.id) === String(botAdminId)) return false;
        const createdAt = Number(msg.created_at);
        return createdAt >= lookbackCutoff;
    });

    if (humanAgentActive) {
        logger.info(`👤  Conversation ${conversationId} has an active human agent — skipping bot reply, saving data only`);

        const analysis = await analyzeConversation(messages.map(msg => ({ ...msg, conversationId })));
        const summaries = await generateSummaries(messages);

        await db.collection('conversations').updateOne(
            { id: conversationId },
            {
                $set: {
                    ...conversation,
                    last_synced_at: new Date(),
                    messages: messages,
                    message_count: messages.length,
                    last_message: messages[messages.length - 1] || null,
                    summaries: {
                        short: summaries.short_summary,
                        long: summaries.long_summary,
                        generated_at: new Date()
                    },
                    analysis: {
                        ...analysis,
                        generated_at: new Date()
                    },
                    aiSuggestedReply: null,
                    humanAgentActive: true,
                }
            },
            { upsert: true }
        );

        return { analysis, summaries, aiSuggestedReply: null, skipped: true, reason: 'human_agent_active' };
    }

    // Immediately claim the conversation and let the customer know we're on it
    // This fires before analysis/summary so the customer isn't waiting in silence
    await assignConversation(conversationId);
    await sendTypingPlaceholder(conversationId);

    const analysis = await analyzeConversation(messages.map(msg => ({
        ...msg,
        conversationId
    })));
    const summaries = await generateSummaries(messages);

    // Generate AI suggested reply based on analysis summary + category
    // Use config-driven contact type routing
    let aiSuggestedReply = null;
    let handedOffToHuman = false;

    const ctConfig = contactTypeMap.get(analysis.contactType);

    if (ctConfig?.skipAiReply) {
        // This contact type should be silently handed off (e.g. partnership_offer)
        logger.info(`🤝 Conversation ${conversationId} classified as ${analysis.contactType} — skipping AI reply (config: skipAiReply)`);
        await unassignConversation(conversationId);
        handedOffToHuman = true;
    } else if (ctConfig?.staticReply) {
        // Contact type has a static reply (e.g. refund_request)
        // Only send static reply on the FIRST interaction.
        // If the bot already replied, fall through to AI pipeline for escalation.
        const escalationLookbackDays = config.behavior.escalationLookbackDays;
        const escalationCutoff = new Date(Date.now() - escalationLookbackDays * 24 * 60 * 60 * 1000);
        const priorBotReplies = (existing?.aiReplyTimestamps || [])
            .filter(ts => new Date(ts) >= escalationCutoff).length;

        if (priorBotReplies === 0) {
            logger.info(`💬 Conversation ${conversationId} classified as ${analysis.contactType} — using static reply (first time)`);
            aiSuggestedReply = {
                suggestedReply: ctConfig.staticReply,
                primaryArticleTitle: ctConfig.label,
                primaryArticleUrl: '',
                similarityScore: 1,
                matchedArticles: [],
            };
        } else {
            // Already sent static reply before — use AI pipeline with escalation
            logger.info(`💬 Conversation ${conversationId} is a repeat ${analysis.contactType} (${priorBotReplies} prior replies) — using AI pipeline with escalation`);
            const searchQuery = buildSearchQuery(analysis);

            if (searchQuery) {
                try {
                    aiSuggestedReply = await articleSearch.generateAiSuggestedReply(conversationId, searchQuery, messages, analysis.contactType, priorBotReplies);
                } catch (aiReplyErr) {
                    logger.error(`Failed to generate AI suggested reply for ${conversationId}:`, aiReplyErr.message);
                }
            }

            // Handle escalation / no-reply
            if (aiSuggestedReply?.escalateToHuman) {
                logger.info(`🚨 AI escalated conversation ${conversationId} to human: ${aiSuggestedReply.escalationReason}`);
                await sendHandoffMessage(conversationId);
                await unassignConversation(conversationId);
                aiSuggestedReply = null;
                handedOffToHuman = true;
            } else if (!aiSuggestedReply) {
                await sendHandoffMessage(conversationId);
                await unassignConversation(conversationId);
                handedOffToHuman = true;
            }
        }
    } else {
        // Standard AI reply flow
        const searchQuery = buildSearchQuery(analysis);

        if (searchQuery) {
            try {
                // Only count AI replies within the escalation lookback window
                const escalationLookbackDays = config.behavior.escalationLookbackDays;
                const escalationCutoff = new Date(Date.now() - escalationLookbackDays * 24 * 60 * 60 * 1000);
                const priorBotReplies = (existing?.aiReplyTimestamps || [])
                    .filter(ts => new Date(ts) >= escalationCutoff).length;
                aiSuggestedReply = await articleSearch.generateAiSuggestedReply(conversationId, searchQuery, messages, analysis.contactType, priorBotReplies);
            } catch (aiReplyErr) {
                logger.error(`Failed to generate AI suggested reply for ${conversationId}:`, aiReplyErr.message);
            }
        }

        // If the AI decided to escalate to a human, hand off and unassign
        if (aiSuggestedReply?.escalateToHuman) {
            logger.info(`🚨 AI escalated conversation ${conversationId} to human: ${aiSuggestedReply.escalationReason}`);
            await sendHandoffMessage(conversationId);
            await unassignConversation(conversationId);
            aiSuggestedReply = null; // don't send an AI reply
            handedOffToHuman = true;
        } else if (!aiSuggestedReply) {
            // If we couldn't produce a reply at all, hand off honestly and unassign
            await sendHandoffMessage(conversationId);
            await unassignConversation(conversationId);
            handedOffToHuman = true;
        }
    }

    // Send AI reply to customer via Intercom + post to Slack for visibility
    if (aiSuggestedReply) {
        try {
            await replyToConversation(
                conversationId,
                aiSuggestedReply.suggestedReply,
                aiSuggestedReply.matchedArticles || []
            );
        } catch (intercomErr) {
            logger.error(`Failed to send Intercom reply for ${conversationId}:`, intercomErr.message);
        }

        // Post to Slack for visibility and feedback
        await sendAiSuggestedReply(conversationId, aiSuggestedReply, analysis);
    }

    // Save to database
    // Determine if we actually sent an AI reply (not escalation/handoff/null)
    const didSendAiReply = aiSuggestedReply && !aiSuggestedReply.escalateToHuman;

    const updateOp = {
        $set: {
            ...conversation,
            last_synced_at: new Date(),
            messages: messages,
            message_count: messages.length,
            last_message: messages[messages.length - 1] || null,
            summaries: {
                short: summaries.short_summary,
                long: summaries.long_summary,
                generated_at: new Date()
            },
            analysis: {
                ...analysis,
                generated_at: new Date()
            },
            aiSuggestedReply: aiSuggestedReply ? {
                suggestedReply: aiSuggestedReply.suggestedReply,
                articleTitle: aiSuggestedReply.primaryArticleTitle,
                articleUrl: aiSuggestedReply.primaryArticleUrl,
                similarityScore: aiSuggestedReply.similarityScore,
                matchedArticles: aiSuggestedReply.matchedArticles || [],
                generated_at: new Date()
            } : null,
            handedOffToHuman: handedOffToHuman || false,
        },
    };

    // Push a timestamp each time we send a real AI reply
    if (didSendAiReply) {
        updateOp.$push = { aiReplyTimestamps: new Date() };
    }

    await db.collection('conversations').updateOne(
        { id: conversationId },
        updateOp,
        { upsert: true }
    );

    return {
        analysis,
        summaries,
        aiSuggestedReply
    };
}


// ─── Intercom Webhook ────────────────────────────────────────────────────────

/**
 * Verifies the HMAC-SHA1 signature sent by Intercom in the X-Hub-Signature header.
 * @param {Buffer} rawBody - The raw request body buffer
 * @param {string} signatureHeader - The X-Hub-Signature header value
 * @param {string} secret - The webhook secret (client secret from Developer Hub)
 * @returns {boolean} true if the signature is valid
 */
function verifyIntercomWebhookSignature(rawBody, signatureHeader, secret) {
    if (!secret) return true; // No secret configured — allow through (dev mode)
    if (!signatureHeader || !rawBody) return false;

    const expected = 'sha1=' + crypto.createHmac('sha1', secret).update(rawBody).digest('hex');
    const sigBuf = Buffer.from(signatureHeader.trim(), 'utf8');
    const expBuf = Buffer.from(expected.trim(), 'utf8');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
}

/**
 * Intercom Webhook endpoint.
 * Subscribe to topics: conversation.user.created, conversation.user.replied
 * in the Intercom Developer Hub. This replaces the need for Intercom Workflows.
 */
app.post('/webhooks/intercom', async (req, res) => {
    const webhookSecret = process.env.INTERCOM_WEBHOOK_SECRET;

    // 1. Verify HMAC-SHA1 signature
    if (!verifyIntercomWebhookSignature(req.rawBody, req.headers['x-hub-signature'], webhookSecret)) {
        logger.error('[Intercom Webhook] ❌ Invalid signature — rejecting');
        return res.status(401).json({ error: 'Invalid signature' });
    }

    // 2. Respond 200 immediately (Intercom expects response within 5s)
    res.status(200).send('ok');

    const body = req.body;
    const topic = body.topic;
    const conversationId = body.data?.item?.id;

    logger.info(`[Intercom Webhook] Received: topic=${topic}, conversationId=${conversationId || 'unknown'}`);

    // Process both new conversations and replies
    if (topic !== 'conversation.user.created' && topic !== 'conversation.user.replied') {
        logger.info(`[Intercom Webhook] Ignoring topic: ${topic}`);
        return;
    }

    // For new conversations, skip if the first message is just a topic picker button click
    // (e.g. "Other", "Billing") — wait for the user's real message via conversation.user.replied
    if (topic === 'conversation.user.created') {
        const firstMessage = (body.data?.item?.source?.body || '').replace(/<[^>]*>/g, '').trim();
        const contactTypeLabels = config.contactTypes.map(ct => ct.label.toLowerCase());
        const isButtonClick = firstMessage.length < 30
            && (contactTypeLabels.includes(firstMessage.toLowerCase()) || firstMessage.toLowerCase() === 'other');
        if (isButtonClick) {
            logger.info(`[Intercom Webhook] ⏭️  Skipping topic picker button: "${firstMessage}"`);
            return;
        }
    }

    if (!conversationId) {
        logger.error('[Intercom Webhook] ❌ No conversation ID in payload');
        return;
    }

    try {
        // 3. Engagement filters

        // a) Already handed off to human — never process again
        const existing = await db.collection('conversations').findOne(
            { id: conversationId },
            { projection: { handedOffToHuman: 1 } }
        );
        if (existing?.handedOffToHuman) {
            logger.info(`[Intercom Webhook] ⏭️  Conversation ${conversationId} already handed off — skipping`);
            return;
        }

        // b) Assigned to a human admin — skip (bot only engages with unassigned conversations)
        const assignee = body.data?.item?.assignee;
        const botAdminId = process.env.INTERCOM_ADMIN_ID;
        if (assignee && assignee.type === 'admin' && String(assignee.id) !== String(botAdminId)) {
            logger.info(`[Intercom Webhook] ⏭️  Conversation ${conversationId} assigned to human admin ${assignee.id} — skipping`);
            return;
        }

        // 4. Concurrency lock — prevent duplicate processing when user sends rapid messages
        const now = new Date();
        let lockAcquired = false;
        try {
            const lockResult = await db.collection('conversation_locks').findOneAndUpdate(
                {
                    conversationId,
                    $or: [
                        { lockedUntil: { $lt: now } },
                        { lockedUntil: { $exists: false } }
                    ]
                },
                { $set: { lockedUntil: new Date(Date.now() + 120000), lockedAt: now } },
                { upsert: true, returnDocument: 'after' }
            );
            lockAcquired = !!lockResult;
        } catch (err) {
            if (err.code === 11000) {
                // Duplicate key error — lock is held by another process
                lockAcquired = false;
            } else {
                throw err;
            }
        }

        if (!lockAcquired) {
            logger.info(`[Intercom Webhook] 🔒 Conversation ${conversationId} is already being processed — skipping`);
            return;
        }

        // 5. Fetch full conversation and run existing pipeline
        try {
            logger.info(`[Intercom Webhook] 🔄 Processing conversation ${conversationId}…`);
            const completeConversation = await fetchConversation(conversationId);

            // c) If the conversation is already closed, an Intercom workflow
            //    or human already handled it — don't send a duplicate reply.
            //    (When a customer replies to a closed conversation, Intercom
            //    re-opens it before firing the webhook, so this is safe.)
            if (completeConversation.state === 'closed') {
                logger.info(`[Intercom Webhook] ⏭️  Conversation ${conversationId} is already closed — skipping`);
                return;
            }

            // d) If the native Intercom workflow/Fin bot is handling this conversation, skip.
            //    Part types like 'quick_reply' and 'language_detection_details' are exclusive
            //    to Intercom's built-in workflow — our bot never generates these.
            if (isNativeWorkflowActive(completeConversation)) {
                logger.info(`[Intercom Webhook] ⏭️  Conversation ${conversationId} — native Intercom workflow bot is active, skipping`);
                return;
            }

            await analyzeAndSaveConversation(conversationId, completeConversation, db);
            logger.info(`[Intercom Webhook] ✅ Conversation ${conversationId} processed successfully`);
        } finally {
            // Always release the lock
            await db.collection('conversation_locks').deleteOne({ conversationId });
        }
    } catch (error) {
        logger.error(`[Intercom Webhook] ❌ Error processing conversation ${conversationId}: ${error.message}`, error.stack);
    }
});

// ─── Slack Events API ────────────────────────────────────────────────────────

/**
 * Handles Slack Events API requests.
 * - URL verification challenge (one-time setup)
 * - message events: when someone replies in a thread tagging the bot,
 *   treat it as feedback on the AI suggested reply.
 */
app.post('/slack/events', async (req, res) => {
    const body = req.body;

    logger.info(`[Slack Events] Received event — raw body: ${JSON.stringify(body).substring(0, 500)}`);

    // Slack URL verification challenge
    if (body.type === 'url_verification') {
        logger.info('[Slack Events] URL verification challenge received');
        return res.json({ challenge: body.challenge });
    }

    // Acknowledge immediately (Slack requires response within 3s)
    res.status(200).send();

    // Extract the event — handle both standard envelope (event_callback) and direct event
    let event;
    if (body.type === 'event_callback' && body.event) {
        event = body.event;
    } else if (body.event) {
        event = body.event;
    } else if (body.type === 'message' || body.channel) {
        // Some Slack configurations send the event directly as the body
        event = body;
    } else {
        logger.info(`[Slack Events] Ignoring: unrecognized structure — type=${body.type}, keys=${Object.keys(body).join(',')}`);
        return;
    }
    logger.info(`[Slack Events] Event details: type=${event.type}, channel=${event.channel}, thread_ts=${event.thread_ts || 'none'}, subtype=${event.subtype || 'none'}, bot_id=${event.bot_id || 'none'}, user=${event.user || 'none'}, text="${(event.text || '').substring(0, 100)}"`);

    // Only process thread replies in the AI replies channel
    if (event.type !== 'message') {
        logger.info(`[Slack Events] Ignoring: not a message event (type=${event.type})`);
        return;
    }
    if (event.channel !== AI_REPLIES_CHANNEL_ID) {
        logger.info(`[Slack Events] Ignoring: wrong channel (${event.channel} !== ${AI_REPLIES_CHANNEL_ID})`);
        return;
    }
    if (!event.thread_ts) {
        logger.info('[Slack Events] Ignoring: not a thread reply (no thread_ts)');
        return;
    }
    if (event.subtype === 'bot_message' || event.bot_id) {
        logger.info(`[Slack Events] Ignoring: bot message (subtype=${event.subtype}, bot_id=${event.bot_id})`);
        return;
    }

    try {
        // Check if the bot is mentioned in the message
        const botId = await getBotUserId();
        logger.info(`[Slack Events] Bot user ID: ${botId}`);

        if (!botId) {
            logger.error('[Slack Events] Could not resolve bot user ID');
            return;
        }

        const isMentioned = event.text?.includes(`<@${botId}>`);
        logger.info(`[Slack Events] Bot mentioned: ${isMentioned} (looking for <@${botId}> in "${(event.text || '').substring(0, 100)}")`);

        if (!isMentioned) {
            logger.info('[Slack Events] Ignoring: bot not mentioned');
            return;
        }

        // Extract the correction text (remove the bot mention)
        const correction = event.text.replace(new RegExp(`<@${botId}>`, 'g'), '').trim();
        if (!correction) {
            logger.info('[Slack Events] Ignoring: empty correction after removing bot mention');
            return;
        }

        logger.info(`[Slack Events] ✅ Feedback received in thread ${event.thread_ts}: "${correction.substring(0, 150)}"`);

        // Find the conversation ID from the parent message
        const conversationId = await getConversationIdFromThread(event.channel, event.thread_ts);
        logger.info(`[Slack Events] Extracted conversation ID: ${conversationId || 'null'}`);

        if (!conversationId) {
            logger.error('[Slack Events] ❌ Could not extract conversation ID from thread parent message');
            return;
        }

        logger.info(`[Slack Events] Processing feedback for conversation ${conversationId}…`);

        // Run the feedback processor
        const result = await articleSearch.processFeedback(conversationId, correction, db);

        logger.info(`[Slack Events] ✅ Feedback result: action=${result.action}, confidence=${result.confidence}`);

        // Post the result back to the thread
        await sendFeedbackResult(event.thread_ts, result);

        logger.info(`[Slack Events] ✅ Feedback posted to thread for conversation ${conversationId}`);
    } catch (error) {
        logger.error(`[Slack Events] ❌ Error processing feedback: ${error.message}`, error.stack);
    }
});

const PORT = process.env.PORT || 3001;

// Start the server only after connecting to MongoDB
async function startServer() {
    try {
        db = await connectToDatabase();

        // Make db available to conversation service
        const conversationService = require('./services/conversation');
        conversationService.setDb(db);

        // Ensure indexes for webhook concurrency locks
        await db.collection('conversation_locks').createIndex(
            { conversationId: 1 },
            { unique: true }
        );
        // Auto-clean stale locks after their TTL expires
        await db.collection('conversation_locks').createIndex(
            { lockedUntil: 1 },
            { expireAfterSeconds: 0 }
        );

        // Test Slack connection
        const slackConnected = await testSlackConnection();
        if (!slackConnected) {
            logger.error('Warning: Slack connection failed - notifications will not be sent');
        }

        // Load article embeddings for RAG article suggestions
        articleSearch.init();

        // Schedule daily analytics
        scheduleDailyAnalytics(db);

        app.listen(PORT, () => {
            logger.info(`Server is running on http://localhost:${PORT}`);
        });
    } catch (error) {
        logger.error('Failed to start server:', error);
        process.exit(1);
    }
}

// Only start the server when run directly (not when required by tests)
if (require.main === module) {
    startServer();
}

// Export for testing
module.exports = { verifyIntercomWebhookSignature, isNativeWorkflowActive, startServer };
