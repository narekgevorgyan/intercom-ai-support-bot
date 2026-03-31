const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const logger = require('../services/logger');
const { analyzeConversation, generateSummaries } = require('../services/conversation');
const articleSearch = require('../services/articleSearch');

const router = express.Router();

const REQUEST_TIMEOUT_MS = 30000;

const DEFAULT_NO_MATCH_REPLY = "I wasn't able to find a specific answer to your question. "
    + "Let me connect you with a team member who can help.";

// ─── Auth Middleware ─────────────────────────────────────────────────────────

function authenticateApiKey(req, res, next) {
    if (!process.env.API_KEY) {
        return res.status(503).json({ error: 'API not configured' });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing Authorization header (expected: Bearer <key>)' });
    }

    const token = authHeader.slice(7);
    const expected = process.env.API_KEY;

    if (token.length !== expected.length) {
        return res.status(401).json({ error: 'Invalid API key' });
    }

    const isValid = crypto.timingSafeEqual(
        Buffer.from(token, 'utf-8'),
        Buffer.from(expected, 'utf-8')
    );

    if (!isValid) {
        return res.status(401).json({ error: 'Invalid API key' });
    }

    next();
}

router.use(authenticateApiKey);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function normalizeApiMessages(messages) {
    return messages.map((msg, i) => ({
        author: {
            type: msg.role === 'customer' ? 'user' : 'admin',
        },
        text: msg.text || '',
        created_at: msg.timestamp
            ? Math.floor(new Date(msg.timestamp).getTime() / 1000)
            : Math.floor(Date.now() / 1000) - (messages.length - i),
    }));
}

function buildSearchQuery(analysis) {
    return analysis.summary ? `[${analysis.contactType}] ${analysis.summary}` : null;
}

function validateRequest(body) {
    const errors = [];

    if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
        errors.push('messages must be a non-empty array');
        return errors;
    }

    const validRoles = new Set(['customer', 'agent']);
    let hasCustomer = false;

    for (let i = 0; i < body.messages.length; i++) {
        const msg = body.messages[i];
        if (!msg.role || !validRoles.has(msg.role)) {
            errors.push(`messages[${i}].role must be "customer" or "agent"`);
        }
        if (msg.role === 'customer') hasCustomer = true;
        if (msg.text != null && typeof msg.text !== 'string') {
            errors.push(`messages[${i}].text must be a string`);
        }
    }

    if (!hasCustomer) {
        errors.push('messages must contain at least one customer message');
    }

    return errors;
}

// ─── POST /reply ─────────────────────────────────────────────────────────────

router.post('/reply', async (req, res) => {
    const requestId = `api-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
        if (!articleSearch.isInitialized()) {
            return res.status(503).json({ error: 'Service not ready — article embeddings not loaded' });
        }

        const errors = validateRequest(req.body);
        if (errors.length > 0) {
            return res.status(400).json({ error: 'Validation failed', details: errors });
        }

        const normalizedMessages = normalizeApiMessages(req.body.messages);

        logger.info(`📡 API request ${requestId}: ${req.body.messages.length} messages`);

        const pipeline = async () => {
            const analysis = await analyzeConversation(normalizedMessages, { skipNotifications: true });

            if (analysis.error) {
                throw new Error(`Analysis failed: ${analysis.error}`);
            }

            const summaries = await generateSummaries(normalizedMessages);

            const searchQuery = buildSearchQuery(analysis);
            let result = null;

            if (searchQuery) {
                result = await articleSearch.generateAiSuggestedReply(
                    requestId, searchQuery, normalizedMessages, analysis.contactType, 0, { forceReply: true }
                );
            }

            return { analysis, summaries, result };
        };

        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('TIMEOUT')), REQUEST_TIMEOUT_MS)
        );

        let pipelineResult;
        try {
            pipelineResult = await Promise.race([pipeline(), timeoutPromise]);
        } catch (err) {
            if (err.message === 'TIMEOUT') {
                logger.error(`⏱️  API request ${requestId} timed out after ${REQUEST_TIMEOUT_MS}ms`);
                return res.status(504).json({ error: 'Request timed out' });
            }
            throw err;
        }

        const { analysis, result } = pipelineResult;

        // Defensive: if result somehow has escalation (shouldn't happen with forceReply)
        if (result?.escalateToHuman) {
            logger.warn(`⚠️  API request ${requestId}: unexpected escalation despite forceReply — returning fallback`);
            const fallback = config.messages?.apiNoMatchReply || DEFAULT_NO_MATCH_REPLY;
            return res.json({
                action: 'no_match',
                reply: fallback,
                analysis: formatAnalysis(analysis),
                articles: [],
            });
        }

        if (!result) {
            const fallback = config.messages?.apiNoMatchReply || DEFAULT_NO_MATCH_REPLY;
            logger.info(`📡 API request ${requestId}: no articles matched — returning fallback`);
            return res.json({
                action: 'no_match',
                reply: fallback,
                analysis: formatAnalysis(analysis),
                articles: [],
            });
        }

        logger.info(`📡 API request ${requestId}: reply generated (${result.suggestedReply.length} chars, ${result.matchedArticles?.length || 0} articles)`);

        return res.json({
            action: 'reply',
            reply: result.suggestedReply,
            analysis: formatAnalysis(analysis),
            articles: (result.matchedArticles || []).map(a => ({
                title: a.title,
                url: a.url,
                score: a.score,
            })),
        });
    } catch (err) {
        logger.error(`❌ API request ${requestId} failed:`, err.message);
        return res.status(500).json({ error: 'Internal server error', message: err.message });
    }
});

function formatAnalysis(analysis) {
    return {
        contactType: analysis.contactType,
        sentiment: analysis.sentiment,
        sentimentScore: analysis.sentimentScore,
        summary: analysis.summary,
        isPremiumUser: analysis.isPremiumUser,
        requiresAttention: analysis.requiresAttention,
        mentionedPlatforms: analysis.mentionedPlatforms || [],
    };
}

module.exports = router;
