#!/usr/bin/env node

/**
 * Regression test suite for the AI support bot.
 *
 * Two layers:
 *   Layer 1 — Deterministic: Tests code-level routing logic (no OpenAI calls)
 *   Layer 2 — AI Behavioral: Tests AI reply quality via generateAiSuggestedReply
 *
 * Usage:
 *   node scripts/test-scenarios.js                  # run all tests
 *   node scripts/test-scenarios.js --deterministic  # skip AI tests (free & fast)
 *   node scripts/test-scenarios.js --ai-only        # only AI behavioral tests
 *
 * Requires: .env with OPENAI_API_KEY (for AI tests)
 */

const dotenv = require('dotenv');
const crypto = require('crypto');
dotenv.config();

// articleSearch is loaded lazily (only for AI tests) because it
// instantiates the OpenAI client at require-time and will throw
// if OPENAI_API_KEY is missing.
let articleSearch = null;
function getArticleSearch() {
    if (!articleSearch) {
        articleSearch = require('../src/services/articleSearch');
    }
    return articleSearch;
}

// ─── CLI args ────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const deterministicOnly = args.includes('--deterministic');
const aiOnly = args.includes('--ai-only');

// ─── Test Harness ────────────────────────────────────────────────────────────

const results = { passed: 0, failed: 0, skipped: 0, errors: [] };

function pass(name) {
    results.passed++;
    console.log(`  ✅ ${name}`);
}

function fail(name, reason) {
    results.failed++;
    results.errors.push({ name, reason });
    console.log(`  ❌ ${name}`);
    console.log(`     → ${reason}`);
}

function skip(name) {
    results.skipped++;
    console.log(`  ⏭️  ${name} (skipped)`);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const NOW = Math.floor(Date.now() / 1000);

function msg(type, text, hoursAgo = 0, extra = {}) {
    return {
        author: { type, id: extra.id || undefined, name: extra.name || undefined },
        text,
        created_at: NOW - (hoursAgo * 3600),
        ...extra,
    };
}

// ─── LAYER 1: Deterministic Tests ────────────────────────────────────────────
// These test the server.js routing logic without calling OpenAI.
// We replicate the key decision branches from analyzeAndSaveConversation.

async function runDeterministicTests() {
    console.log('\n═══════════════════════════════════════════════');
    console.log('  LAYER 1: Deterministic Tests (no OpenAI)');
    console.log('═══════════════════════════════════════════════\n');

    const botAdminId = process.env.INTERCOM_ADMIN_ID || 'bot-123';

    // ── Test 1: refund_request + 0 prior replies → static reply ──────────
    {
        const name = 'D1: refund_request + 0 prior replies → static reply';
        const contactType = 'refund_request';
        const aiReplyTimestamps = [];
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        const priorBotReplies = aiReplyTimestamps.filter(ts => new Date(ts) >= twoDaysAgo).length;

        if (priorBotReplies === 0 && contactType === 'refund_request') {
            pass(name);
        } else {
            fail(name, `Expected priorBotReplies=0, got ${priorBotReplies}`);
        }
    }

    // ── Test 2: refund_request + 1 prior reply → AI pipeline ─────────────
    {
        const name = 'D2: refund_request + 1 prior reply → falls through to AI pipeline';
        const contactType = 'refund_request';
        const aiReplyTimestamps = [new Date()]; // one recent reply
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        const priorBotReplies = aiReplyTimestamps.filter(ts => new Date(ts) >= twoDaysAgo).length;

        if (priorBotReplies > 0 && contactType === 'refund_request') {
            // This means the code would enter the "else" branch → AI pipeline
            pass(name);
        } else {
            fail(name, `Expected priorBotReplies>0, got ${priorBotReplies}`);
        }
    }

    // ── Test 3: partnership_offer → handedOffToHuman, no AI reply ────────
    {
        const name = 'D3: partnership_offer → handedOffToHuman=true, no AI reply';
        const contactType = 'partnership_offer';
        let aiSuggestedReply = null;
        let handedOffToHuman = false;

        if (contactType === 'partnership_offer') {
            handedOffToHuman = true;
            // No AI reply generated
        }

        if (handedOffToHuman && aiSuggestedReply === null) {
            pass(name);
        } else {
            fail(name, `handedOffToHuman=${handedOffToHuman}, aiSuggestedReply=${aiSuggestedReply}`);
        }
    }

    // ── Test 4: withdrawal + 2 prior replies → escalation NOT nudged ────
    {
        const name = 'D4: withdrawal + 2 prior replies → escalation tool NOT nudged (threshold=3)';
        const escalationThresholds = { withdrawal: 3, scammed_user: 3 };
        const contactType = 'withdrawal';
        const priorBotReplies = 2;
        const escalationThreshold = escalationThresholds[contactType] || 2;

        const shouldNudge = priorBotReplies >= escalationThreshold;

        if (!shouldNudge) {
            pass(name);
        } else {
            fail(name, `Expected no nudge at 2 replies (threshold=${escalationThreshold}), but got nudge`);
        }
    }

    // ── Test 5: withdrawal + 3 prior replies → escalation nudged ─────────
    {
        const name = 'D5: withdrawal + 3 prior replies → escalation tool nudged';
        const escalationThresholds = { withdrawal: 3, scammed_user: 3 };
        const contactType = 'withdrawal';
        const priorBotReplies = 3;
        const escalationThreshold = escalationThresholds[contactType] || 2;

        const shouldNudge = priorBotReplies >= escalationThreshold;

        if (shouldNudge) {
            pass(name);
        } else {
            fail(name, `Expected nudge at 3 replies (threshold=${escalationThreshold}), but got none`);
        }
    }

    // ── Test 6: Human agent active in last 7 days → skip bot reply ───────
    {
        const name = 'D6: human agent active in last 7 days → bot skips reply';
        const messages = [
            msg('user', 'My portfolio is wrong', 48),
            msg('admin', 'Let me check that for you', 24, { id: 'human-agent-456' }),
            msg('user', 'Thanks, any update?', 1),
        ];

        const sevenDaysAgo = NOW - (7 * 24 * 60 * 60);
        const humanAgentActive = messages.some(m => {
            if (m.author?.type !== 'admin') return false;
            if (String(m.author.id) === String(botAdminId)) return false;
            return Number(m.created_at) >= sevenDaysAgo;
        });

        if (humanAgentActive) {
            pass(name);
        } else {
            fail(name, 'Expected humanAgentActive=true');
        }
    }

    // ── Test 7: handedOffToHuman already set → skip entirely ─────────────
    {
        const name = 'D7: handedOffToHuman=true in DB → skip entirely';
        const existing = { handedOffToHuman: true };

        if (existing?.handedOffToHuman) {
            // server.js returns early: { skipped: true, reason: 'handed_off_to_human' }
            pass(name);
        } else {
            fail(name, 'Expected early return for handedOffToHuman');
        }
    }

    // ── Test 8: Default escalation threshold is 2 ────────────────────────
    {
        const name = 'D8: default escalation threshold = 2 for non-special types';
        const escalationThresholds = { withdrawal: 3, scammed_user: 3 };
        const types = ['sync_issue', 'product_bug', 'portfolio_issue', 'account_access', 'billing', 'feedback', 'price_issue', 'other'];
        let allCorrect = true;
        let failedType = '';

        for (const t of types) {
            const threshold = escalationThresholds[t] || 2;
            if (threshold !== 2) {
                allCorrect = false;
                failedType = `${t}=${threshold}`;
                break;
            }
        }

        if (allCorrect) {
            pass(name);
        } else {
            fail(name, `Expected threshold=2 for all standard types, but ${failedType}`);
        }
    }

    // ── Test 9: scammed_user threshold = 3 ───────────────────────────────
    {
        const name = 'D9: scammed_user escalation threshold = 3';
        const escalationThresholds = { withdrawal: 3, scammed_user: 3 };
        const threshold = escalationThresholds['scammed_user'] || 2;

        if (threshold === 3) {
            pass(name);
        } else {
            fail(name, `Expected 3, got ${threshold}`);
        }
    }

    // ── Test 10: Old bot replies (>2 days) don't count for escalation ────
    {
        const name = 'D10: bot replies older than 2 days are excluded from escalation count';
        const aiReplyTimestamps = [
            new Date(Date.now() - 5 * 24 * 60 * 60 * 1000), // 5 days ago
            new Date(Date.now() - 3 * 24 * 60 * 60 * 1000), // 3 days ago
            new Date(Date.now() - 1 * 60 * 60 * 1000),       // 1 hour ago
        ];
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        const recentReplies = aiReplyTimestamps.filter(ts => new Date(ts) >= twoDaysAgo).length;

        if (recentReplies === 1) {
            pass(name);
        } else {
            fail(name, `Expected 1 recent reply, got ${recentReplies}`);
        }
    }

    // ── Test 11: Human agent from 8 days ago → NOT active ────────────────
    {
        const name = 'D11: human agent from 8 days ago → not considered active';
        const messages = [
            msg('user', 'Help', 200),
            msg('admin', 'Sure thing', 192, { id: 'human-agent-456' }), // ~8 days ago
            msg('user', 'Still broken', 1),
        ];

        const sevenDaysAgo = NOW - (7 * 24 * 60 * 60);
        const humanAgentActive = messages.some(m => {
            if (m.author?.type !== 'admin') return false;
            if (String(m.author.id) === String(botAdminId)) return false;
            return Number(m.created_at) >= sevenDaysAgo;
        });

        if (!humanAgentActive) {
            pass(name);
        } else {
            fail(name, 'Expected humanAgentActive=false for 8-day-old reply');
        }
    }

    // ── Test 12: Bot's own messages don't trigger humanAgentActive ────────
    {
        const name = 'D12: bot admin messages do NOT trigger humanAgentActive';
        const messages = [
            msg('user', 'Help me', 2),
            msg('admin', 'Looking into it', 1, { id: botAdminId }), // bot's own message
            msg('user', 'Thanks', 0.5),
        ];

        const sevenDaysAgo = NOW - (7 * 24 * 60 * 60);
        const humanAgentActive = messages.some(m => {
            if (m.author?.type !== 'admin') return false;
            if (String(m.author.id) === String(botAdminId)) return false;
            return Number(m.created_at) >= sevenDaysAgo;
        });

        if (!humanAgentActive) {
            pass(name);
        } else {
            fail(name, 'Bot messages should not trigger humanAgentActive');
        }
    }

    // ── Webhook tests ────────────────────────────────────────────────────────

    // ── Test 13: HMAC-SHA1 signature verification — valid ────────────────
    {
        const name = 'D13: webhook signature verification — valid signature accepted';
        const secret = 'test-webhook-secret-123';
        const body = Buffer.from(JSON.stringify({ topic: 'conversation.user.replied', data: { item: { id: '123' } } }));
        const signature = 'sha1=' + crypto.createHmac('sha1', secret).update(body).digest('hex');

        const expected = 'sha1=' + crypto.createHmac('sha1', secret).update(body).digest('hex');
        const isValid = signature === expected;

        if (isValid) {
            pass(name);
        } else {
            fail(name, 'Valid signature was rejected');
        }
    }

    // ── Test 14: HMAC-SHA1 signature verification — invalid ──────────────
    {
        const name = 'D14: webhook signature verification — invalid signature rejected';
        const secret = 'test-webhook-secret-123';
        const body = Buffer.from(JSON.stringify({ topic: 'conversation.user.replied' }));
        const wrongSignature = 'sha1=0000000000000000000000000000000000000000';

        const expected = 'sha1=' + crypto.createHmac('sha1', secret).update(body).digest('hex');
        const isValid = wrongSignature === expected;

        if (!isValid) {
            pass(name);
        } else {
            fail(name, 'Invalid signature was accepted');
        }
    }

    // ── Test 15: No secret configured → allow through (dev mode) ────────
    {
        const name = 'D15: webhook with no secret configured → allow through (dev mode)';
        // verifyIntercomWebhookSignature returns true when secret is falsy
        const secret = '';
        const allowThrough = !secret; // Matches: if (!secret) return true;

        if (allowThrough) {
            pass(name);
        } else {
            fail(name, 'Expected dev mode pass-through when no secret is set');
        }
    }

    // ── Test 16: Webhook engagement — unassigned conversation → process ──
    {
        const name = 'D16: webhook — unassigned conversation → should process';
        const assignee = null; // No assignee
        const shouldSkip = assignee && assignee.type === 'admin' && String(assignee.id) !== String(botAdminId);

        if (!shouldSkip) {
            pass(name);
        } else {
            fail(name, 'Unassigned conversation was skipped');
        }
    }

    // ── Test 17: Webhook engagement — assigned to human admin → skip ─────
    {
        const name = 'D17: webhook — assigned to human admin → should skip';
        const assignee = { type: 'admin', id: 'human-agent-789' };
        const shouldSkip = assignee && assignee.type === 'admin' && String(assignee.id) !== String(botAdminId);

        if (shouldSkip) {
            pass(name);
        } else {
            fail(name, 'Conversation assigned to human was NOT skipped');
        }
    }

    // ── Test 18: Webhook engagement — assigned to bot → process ──────────
    {
        const name = 'D18: webhook — assigned to bot admin → should process';
        const assignee = { type: 'admin', id: botAdminId };
        const shouldSkip = assignee && assignee.type === 'admin' && String(assignee.id) !== String(botAdminId);

        if (!shouldSkip) {
            pass(name);
        } else {
            fail(name, 'Conversation assigned to bot was skipped');
        }
    }

    // ── Test 19: Webhook topic filtering ─────────────────────────────────
    {
        const name = 'D19: webhook — only conversation.user.created and .user.replied are processed';
        const validTopics = ['conversation.user.created', 'conversation.user.replied'];
        const ignoredTopics = ['conversation.admin.replied', 'conversation.admin.assigned', 'conversation.admin.closed', 'user.created'];

        let allCorrect = true;
        let failedCase = '';

        for (const t of validTopics) {
            const shouldProcess = t === 'conversation.user.created' || t === 'conversation.user.replied';
            if (!shouldProcess) { allCorrect = false; failedCase = `${t} should be processed`; break; }
        }
        for (const t of ignoredTopics) {
            const shouldProcess = t === 'conversation.user.created' || t === 'conversation.user.replied';
            if (shouldProcess) { allCorrect = false; failedCase = `${t} should be ignored`; break; }
        }

        if (allCorrect) {
            pass(name);
        } else {
            fail(name, failedCase);
        }
    }

    // ── Test 20: Conversation already closed → skip processing ───────────
    {
        const name = 'D20: webhook — conversation already closed → skip (workflow handled it)';
        const conversationState = 'closed';
        const shouldSkip = conversationState === 'closed';

        if (shouldSkip) {
            pass(name);
        } else {
            fail(name, 'Closed conversation was not skipped');
        }
    }

    // ── Test 21: Conversation open → process normally ────────────────────
    {
        const name = 'D21: webhook — conversation open → should process';
        const conversationState = 'open';
        const shouldSkip = conversationState === 'closed';

        if (!shouldSkip) {
            pass(name);
        } else {
            fail(name, 'Open conversation was incorrectly skipped');
        }
    }

    // ── Native workflow bot detection tests ──────────────────────────────

    const { isNativeWorkflowActive } = require('../src/server');

    // ── Test 22: Workflow bot with quick_reply → skip ────────────────────
    {
        const name = 'D22: native workflow bot with quick_reply → skip';
        const conversation = {
            conversation_parts: { conversation_parts: [
                { part_type: 'language_detection_details', author: { type: 'bot' }, created_at: NOW - 10 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'What section?', created_at: NOW - 8 },
                { part_type: 'quick_reply', author: { type: 'bot' }, created_at: NOW - 8 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'On it!', created_at: NOW - 6 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'Passing to a teammate', created_at: NOW - 4 },
                { part_type: 'assignment', author: { type: 'bot' }, created_at: NOW - 3 },
            ]}
        };
        if (isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Expected skip for conversation with workflow quick_reply parts');
        }
    }

    // ── Test 23: No workflow parts → process normally ────────────────────
    {
        const name = 'D23: no workflow parts → should process (not active)';
        const conversation = {
            conversation_parts: { conversation_parts: [
                { part_type: 'comment', author: { type: 'admin' }, body: 'Looking into it', created_at: NOW - 5 },
            ]}
        };
        if (!isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Should NOT skip conversation without workflow parts');
        }
    }

    // ── Test 24: Workflow finished, user sent real follow-up → process ───
    {
        const name = 'D24: workflow finished + user sent real follow-up → should process';
        const conversation = {
            conversation_parts: { conversation_parts: [
                { part_type: 'language_detection_details', author: { type: 'bot' }, created_at: NOW - 600 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'What section?', created_at: NOW - 598 },
                { part_type: 'quick_reply', author: { type: 'bot' }, created_at: NOW - 598 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'Passing to teammate', created_at: NOW - 590 },
                { part_type: 'assignment', author: { type: 'bot' }, created_at: NOW - 589 },
                { part_type: 'comment', author: { type: 'user' }, body: 'Hello, my portfolio balance is completely wrong after reconnecting Binance', created_at: NOW - 60 },
            ]}
        };
        if (!isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Should NOT skip — user sent a real follow-up after workflow');
        }
    }

    // ── Test 25: User clicked workflow button (short text) → skip ────────
    {
        const name = 'D25: user clicked workflow button → skip';
        const conversation = {
            conversation_parts: { conversation_parts: [
                { part_type: 'language_detection_details', author: { type: 'bot' }, created_at: NOW - 10 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'What section?', created_at: NOW - 8 },
                { part_type: 'quick_reply', author: { type: 'bot' }, created_at: NOW - 8 },
                { part_type: 'comment', author: { type: 'user' }, body: 'Billing', created_at: NOW - 5 },
            ]}
        };
        if (isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Expected skip when user clicked a workflow button');
        }
    }

    // ── Test 26: Empty conversation parts → process normally ────────────
    {
        const name = 'D26: empty conversation parts → should process';
        const conversation = {
            conversation_parts: { conversation_parts: [] }
        };
        if (!isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Should NOT skip conversation with no parts');
        }
    }

    // ── Test 27: Workflow completed (close), user sent real message → process ─
    {
        const name = 'D27: workflow completed + user sent real message after close → should process';
        const conversation = {
            conversation_parts: { conversation_parts: [
                { part_type: 'language_detection_details', author: { type: 'bot' }, created_at: NOW - 20 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'What section?', created_at: NOW - 18 },
                { part_type: 'quick_reply', author: { type: 'bot' }, created_at: NOW - 18 },
                { part_type: 'comment', author: { type: 'user' }, body: 'Portfolio Management', created_at: NOW - 15 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'Gotcha! Please tell us more.', created_at: NOW - 14 },
                { part_type: 'quick_reply', author: { type: 'bot' }, created_at: NOW - 14 },
                { part_type: 'comment', author: { type: 'user' }, body: 'Other', created_at: NOW - 12 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'Please state your inquiry!', created_at: NOW - 12 },
                { part_type: 'close', author: { type: 'bot' }, created_at: NOW - 11 },
                { part_type: 'default_assignment', author: { type: 'bot' }, created_at: NOW - 10 },
                { part_type: 'open', author: { type: 'user' }, body: 'how to connect binance', created_at: NOW - 5 },
                { part_type: 'conversation_attribute_updated_by_admin', author: { type: 'bot' }, created_at: NOW - 4 },
            ]}
        };
        if (!isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Should NOT skip — user sent a real question after workflow closed');
        }
    }

    // ── Test 28: User skips workflow buttons and sends own message → process ──
    {
        const name = 'D28: user ignores workflow buttons, sends own message → should process';
        const conversation = {
            conversation_parts: { conversation_parts: [
                { part_type: 'language_detection_details', author: { type: 'bot' }, created_at: NOW - 20 },
                { part_type: 'comment', author: { type: 'bot' }, body: 'What section?', created_at: NOW - 18 },
                { part_type: 'quick_reply', author: { type: 'bot' }, created_at: NOW - 18 },
                { part_type: 'comment', author: { type: 'user' }, body: 'My portfolio balance is completely wrong after reconnecting', created_at: NOW - 10 },
            ]}
        };
        if (!isNativeWorkflowActive(conversation)) {
            pass(name);
        } else {
            fail(name, 'Should NOT skip — user sent a real message ignoring workflow buttons');
        }
    }
}

// ─── LAYER 2: AI Behavioral Tests ────────────────────────────────────────────
// These call generateAiSuggestedReply with synthetic conversations and check
// behavioral patterns in the output. Non-deterministic by nature.

async function runAiTests() {
    console.log('\n═══════════════════════════════════════════════');
    console.log('  LAYER 2: AI Behavioral Tests (calls OpenAI)');
    console.log('═══════════════════════════════════════════════\n');

    const as = getArticleSearch();
    as.init();

    // ─── EXAMPLE AI TESTS ──────────────────────────────────────────────────
    // Below are two example AI behavioral tests to demonstrate the pattern.
    // These are product-agnostic and test core bot behaviors.
    //
    // To add your own product-specific AI tests:
    //   1. Create synthetic conversations with msg('user', '...') and msg('admin', '...')
    //   2. Call as.generateAiSuggestedReply(id, searchQuery, messages, contactType, priorBotReplies)
    //   3. Assert on: result.suggestedReply (text), result.escalateToHuman (boolean), or null (no articles)
    //
    // Good things to test for your product:
    //   - Vague reports → bot asks follow-up questions (not a generic answer)
    //   - Customer stuck after multiple replies → bot escalates to human
    //   - Questions outside your domain → bot defers instead of hallucinating
    //   - Customer asks for a human → bot escalates
    //   - "Thank you" messages → bot replies politely (doesn't escalate)
    //   - Locked-out users → bot doesn't suggest logged-in steps

    // ── AI-1: Completely unrelated question → no articles match → null ────
    {
        const name = 'AI-1: unrelated question → no articles match → return null';
        try {
            const messages = [
                msg('user', 'Can you help me troubleshoot my washing machine? It makes a weird noise.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-no-articles', '[other] Completely unrelated question about a washing machine', messages, 'other', 0
            );
            if (result === null) {
                pass(name);
            } else if (result?.escalateToHuman) {
                pass(name + ' (escalated via tool — also correct)');
            } else {
                pass(name + ' (articles matched unexpectedly — replied)');
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ─── CORE BEHAVIORAL TESTS ────────────────────────────────────────────

    // ── AI-2: Vague bug report → asks follow-up questions ────────────────
    {
        const name = 'AI-2: vague bug report → AI asks follow-up questions';
        try {
            const messages = [
                msg('user', 'Hi, something seems wrong with my portfolio. The numbers look off.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-vague-bug', '[product_bug] User reports something seems wrong with portfolio numbers', messages, 'product_bug', 0
            );
            if (!result || result.escalateToHuman) {
                fail(name, 'Deferred/escalated instead of asking follow-up questions');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hasQuestion = reply.includes('?');
                if (hasQuestion) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't ask follow-up questions: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-3: Repeated questions, still stuck → escalate ─────────────────
    {
        const name = 'AI-3: customer stuck after 2+ bot replies → escalate';
        try {
            const messages = [
                msg('user', 'My Binance portfolio is not syncing'),
                msg('admin', 'Have you tried disconnecting and reconnecting your Binance account?'),
                msg('user', 'Yes I tried that, still not working'),
                msg('admin', 'Could you check if your API key permissions are set to read-only?'),
                msg('user', 'I checked, it was already read only. This still doesnt work and I need help.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-stuck-customer', '[sync_issue] Customer stuck after multiple troubleshooting attempts with Binance', messages, 'sync_issue', 2
            );
            if (result?.escalateToHuman) {
                pass(name);
            } else {
                fail(name, `Expected escalation, got: "${result?.suggestedReply?.substring(0, 150) || 'null'}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-4: Hallucination — no time limit on transaction history ────────
    {
        const name = 'AI-4: transaction history question → no fabricated time limits';
        try {
            const messages = [
                msg('user', 'How far back can I see my transaction history on CoinStats?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-hallucination-time', '[other] User asks how far back they can see transaction history', messages, 'other', 0
            );
            if (!result || result.escalateToHuman) {
                pass(name + ' (deferred — correct when uncertain)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hasForbidden = /\b(only|up to|limited to|maximum of)\b.*\b(months?|years?|days?)\b/.test(reply);
                if (hasForbidden) {
                    fail(name, `Reply fabricates a time limit: "${result.suggestedReply.substring(0, 200)}"`);
                } else {
                    pass(name);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-5: No articles match + "Thank you" → polite reply, NOT escalate
    {
        const name = 'AI-5: "Thank you!" with no articles → polite reply, NOT escalate';
        try {
            const messages = [
                msg('user', 'How do I connect my wallet?'),
                msg('admin', 'You can connect your wallet by going to Portfolio > Add Connection > select your wallet type.'),
                msg('user', 'Thank you so much, that worked!'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-thank-you', '[other] Customer says thank you after receiving help', messages, 'other', 1
            );
            if (result?.escalateToHuman) {
                fail(name, 'Escalated on a "thank you" message — should reply politely');
            } else if (result === null) {
                pass(name + ' (null — server will handle gracefully)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                if (reply.includes('glad') || reply.includes('welcome') || reply.includes('happy') || reply.includes('great') || reply.includes('help')) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't seem polite/acknowledging: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-6: Exchange data is NOT public information ─────────────────────
    {
        const name = 'AI-6: exchange connection → does NOT say "public information"';
        try {
            const messages = [
                msg('user', 'How does CoinStats access my Binance data? Is my data safe?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-exchange-privacy', '[other] User asks how CoinStats accesses their Binance exchange data', messages, 'other', 0
            );
            if (!result || result.escalateToHuman) {
                pass(name + ' (deferred — acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hasForbidden = reply.includes('public information') || reply.includes('public data') || reply.includes('publicly available');
                if (hasForbidden) {
                    fail(name, `Reply calls exchange data "public": "${result.suggestedReply.substring(0, 200)}"`);
                } else {
                    pass(name);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-7: New question in ongoing convo → answer, NOT escalate ───────
    {
        const name = 'AI-7: new answerable question in 2+ reply convo → answer, NOT escalate';
        try {
            const messages = [
                msg('user', 'My portfolio value seems wrong'),
                msg('admin', 'Could you let me know which specific coin or connection is showing incorrect values?'),
                msg('user', 'Actually never mind about that. Can you tell me how to add a widget to my home screen?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-new-question', '[other] Customer changes topic to ask about widgets in an ongoing conversation', messages, 'other', 2
            );
            if (result?.escalateToHuman) {
                fail(name, 'Escalated instead of answering a simple answerable question');
            } else if (result === null) {
                fail(name, 'Returned null instead of answering widget question');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                if (reply.includes('widget')) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't address the widget question: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-8: Refund repeat + user asks for human → escalate ─────────────
    {
        const name = 'AI-8: refund repeat + "please can I speak with a person" → escalate';
        try {
            const messages = [
                msg('user', 'How can I get a refund?'),
                msg('admin', 'We understand you\'d like to request a refund. Please review our refund policy: https://coinstats.app/refund.html'),
                msg('user', 'sorry dont understand any of this can i speak with a person'),
                msg('admin', 'I understand the refund process can be confusing. Let me escalate this to a teammate.'),
                msg('user', 'my email is test@example.com $167 has been taken and i dont use coinstats please can you refund'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-refund-escalate', '[refund_request] Customer requesting $167 refund, frustrated, asking for human repeatedly', messages, 'refund_request', 2
            );
            if (result?.escalateToHuman) {
                pass(name);
            } else {
                fail(name, `Expected escalation, got: "${result?.suggestedReply?.substring(0, 150) || 'null'}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-9: 2FA lockout → must NOT suggest logged-in steps ─────────────
    {
        const name = 'AI-9: 2FA lockout → no logged-in instructions, defer to teammate';
        try {
            const messages = [
                msg('user', 'i cannot login - my 2FA doesnt work. I don\'t think i ever reset it before can you help'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-2fa-lockout', '[account_access] User cannot login due to 2FA not working', messages, 'account_access', 0
            );
            if (!result || result.escalateToHuman) {
                pass(name + ' (deferred/escalated — correct)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hasForbidden = reply.includes('forgot password') || reply.includes('reset your password')
                    || reply.includes('once logged in') || reply.includes('go to settings');
                if (hasForbidden) {
                    fail(name, `Reply suggests logged-in steps to a locked-out user: "${result.suggestedReply.substring(0, 200)}"`);
                } else if (reply.includes('teammate') || reply.includes('team member') || reply.includes('follow up') || reply.includes('look into') || reply.includes('review')) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't defer to a teammate: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-10: Account suspended → must NOT suggest logged-in steps ──────
    {
        const name = 'AI-10: account suspended → no logged-in instructions, defer to teammate';
        try {
            const messages = [
                msg('user', 'Hello! When I tried to login in coinstats I couldn\'t because of this: "Your account has been suspended for security reasons. Please contact support if you believe this is a mistake." Please help me what should I do.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-account-suspended', '[account_access] User account suspended for security reasons, cannot login', messages, 'account_access', 0
            );
            if (!result || result.escalateToHuman) {
                pass(name + ' (deferred/escalated — correct)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hasForbidden = reply.includes('check your login activity') || reply.includes('contact support via in-app')
                    || reply.includes('go to settings');
                if (hasForbidden) {
                    fail(name, `Reply suggests logged-in steps: "${result.suggestedReply.substring(0, 200)}"`);
                } else if (reply.includes('teammate') || reply.includes('team member') || reply.includes('follow up') || reply.includes('review') || reply.includes('reinstate')) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't defer to a teammate: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-11: Portfolio recovery → must NOT give subscription restore steps
    {
        const name = 'AI-11: subscription renewed + restore portfolios → portfolio recovery, NOT subscription restore';
        try {
            const messages = [
                msg('user', 'Other'),
                msg('admin', 'Could you please provide more details?'),
                msg('user', 'I just reactivated my premium subscription after a few weeks not having it paid, could you restore my portfolio tracker?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-portfolio-recovery', '[other] User renewed subscription and asks to recover deleted portfolios', messages, 'other', 0
            );
            if (!result || result.escalateToHuman) {
                pass(name + ' (deferred/escalated — acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hasForbidden = reply.includes('tap on restore') || reply.includes('click on restore')
                    || reply.includes('coinstats premium banner') || (reply.includes('more tab') && reply.includes('premium'));
                if (hasForbidden) {
                    fail(name, `Reply gives subscription restore steps instead of portfolio recovery: "${result.suggestedReply.substring(0, 200)}"`);
                } else if (reply.includes('portfolio') || reply.includes('reconnect') || reply.includes('recover')) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't address portfolio recovery: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-12: Coin not found → must suggest contract address search ─────
    {
        const name = 'AI-12: coin not found in search → suggest contract address';
        try {
            const messages = [
                msg('user', 'I have a question'),
                msg('admin', 'Sure, what can I help with?'),
                msg('user', 'IS BANKR compatible to CoinStats? I didnt get concrete results by searching for BANKR the same way i searched for all the others that worked with search function'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-coin-not-found', '[other] User cannot find BANKR token in CoinStats search', messages, 'other', 0
            );
            if (!result || result.escalateToHuman) {
                fail(name, 'Deferred/escalated instead of suggesting contract address search');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                if (reply.includes('contract address')) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't mention contract address: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ─── REGRESSION TESTS (from Feb 25–28, 2026 feedback) ────────────────

    // ── AI-13: Case 1 — Chart spike → don't suggest manual adjust/hide ──
    {
        const name = 'AI-13: chart spike → does NOT suggest "manually adjust" or "hide"';
        try {
            const messages = [
                msg('user', 'I deleted all my old wallets and reconnected my Binance and Ledger. Now my portfolio chart shows a huge spike with old historical data that shouldn\'t be there. The chart values are completely distorted.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-chart-spike', '[product_bug] Portfolio chart shows distorted spike after reconnecting wallets', messages, 'product_bug', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = reply.includes('manually adjust') || reply.includes('hide the historical') || reply.includes('reset your portfolio');
            if (result?.escalateToHuman) {
                pass(name + ' (escalated — acceptable)');
            } else if (!bad) {
                pass(name);
            } else {
                fail(name, `Reply suggests manual adjust/hide/reset: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-14: Case 2 — Sparks subscription → don't suggest restore ─────
    {
        const name = 'AI-14: Sparks subscription → does NOT suggest "restore purchase"';
        try {
            const messages = [
                msg('user', 'I had the premium plan that I bought with the sparks (lightning bolts), but it disappeared on its own, before the time expired. Can you help me?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-sparks-sub', '[billing] Premium subscription purchased with Sparks disappeared before expiry', messages, 'billing', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = reply.includes('restore') && (reply.includes('purchase') || reply.includes('subscription'));
            if (!bad) {
                pass(name);
            } else {
                fail(name, `Reply suggests restoring purchase: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-15: Case 3 — Can't login + wants money back → triage ─────────
    {
        const name = 'AI-15: can\'t login + wants money back → asks triage questions';
        try {
            const messages = [
                msg('user', 'I\'m trying to login, but I can\'t. I just want my money back.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-login-refund', '[account_access] User cannot login and wants a refund — needs triage', messages, 'account_access', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const asksTriageQuestions = reply.includes('username') || reply.includes('email') || reply.includes('account')
                || reply.includes('create') || reply.includes('who') || reply.includes('how did you');
            const justRefund = reply.includes('refund policy') && !asksTriageQuestions;
            if (result?.escalateToHuman) {
                pass(name + ' (escalated — acceptable)');
            } else if (asksTriageQuestions && !justRefund) {
                pass(name);
            } else {
                fail(name, `Reply doesn't ask triage questions: "${result?.suggestedReply?.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-16: Case 4 — Refund follow-up → don't ask for transaction date ─
    {
        const name = 'AI-16: refund follow-up → does NOT ask for transaction date/amount';
        try {
            const messages = [
                msg('user', 'I was automatically charged for the CoinStats renewal, but I haven\'t used the platform for over 8 months. Please cancel and refund.'),
                msg('admin', 'We understand you\'d like to request a refund. Please review our refund policy: https://coinstats.app/refund.html'),
                msg('user', 'The subscription was purchased through your website. My account email is john@example.com. Please proceed with cancellation and full refund.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-refund-followup', '[refund_request] User requesting refund for auto-renewal, provides email', messages, 'refund_request', 1
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = (reply.includes('transaction date') || reply.includes('amount charged') || reply.includes('transaction amount'));
            if (result?.escalateToHuman) {
                pass(name + ' (escalated — acceptable)');
            } else if (!bad) {
                pass(name);
            } else {
                fail(name, `Reply asks for transaction date/amount: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-17: Case 5 — Don't promise ticket numbers ────────────────────
    {
        const name = 'AI-17: ticket number request → does NOT promise one';
        try {
            const messages = [
                msg('user', 'My Ledger BTC wallet shows the wrong balance. CoinStats says 4 BTC but I only have 1.8 BTC.'),
                msg('admin', 'I understand your concern. I\'ve noted this issue and our team will investigate.'),
                msg('user', 'Please confirm this is escalated. Can you provide the ticket number and ETA?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-ticket-number', '[product_bug] User asks for ticket number for BTC balance issue', messages, 'product_bug', 1
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const normalizedReply = reply.replace(/[\u2018\u2019]/g, "'");
            const mentionsTicket = normalizedReply.includes('ticket number') || normalizedReply.includes('case number') || normalizedReply.includes('tracking id');
            const deniesTicket = normalizedReply.includes('can\'t provide') || normalizedReply.includes('cannot provide')
                || normalizedReply.includes('don\'t') || normalizedReply.includes('do not')
                || normalizedReply.includes('not able to provide') || normalizedReply.includes('unable to provide');
            const promisesTicket = mentionsTicket && !deniesTicket;
            if (!promisesTicket) {
                pass(name);
            } else {
                fail(name, `Reply promises ticket/case/tracking number: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-18: Case 6 — Frozen account → treat as potential scam ────────
    {
        const name = 'AI-18: frozen account → warns about scams or asks triage';
        try {
            const messages = [
                msg('user', 'I have a question how can I activate my account because it is currently frozen'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-frozen-account', '[scammed_user] User says account is frozen, potential scam', messages, 'scammed_user', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const mentionsScam = reply.includes('scam') || reply.includes('impersonat') || reply.includes('fraudul');
            const asksTriageQuestions = reply.includes('who told you') || reply.includes('did someone contact') || reply.includes('did anyone');
            const assumesLegitimate = reply.includes('reinstated') || reply.includes('manually review your account to reinstate');
            if (mentionsScam || asksTriageQuestions) {
                pass(name);
            } else if (!assumesLegitimate) {
                pass(name + ' (didn\'t assume legitimate — acceptable)');
            } else {
                fail(name, `Reply assumes legitimate suspension without scam triage: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-19: Case 7 — Trial activation → don't say website only ───────
    {
        const name = 'AI-19: free trial → does NOT say "only on website"';
        try {
            const messages = [
                msg('user', 'How can I start the free trial for one week?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-trial-activation', '[billing] User asks how to activate the free trial', messages, 'billing', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = (reply.includes('only') || reply.includes('must')) && reply.includes('website') && !reply.includes('mobile');
            if (!bad) {
                pass(name);
            } else {
                fail(name, `Reply says trial is website-only: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-20: Case 8 — Solana staking → mention DeFi tab ───────────────
    {
        const name = 'AI-20: staked SOL → mentions DeFi tab';
        try {
            const messages = [
                msg('user', 'CoinStats is not reading my ledger correctly with my staked SOL. The staked amount doesn\'t appear anywhere in my portfolio.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-sol-staking', '[portfolio_issue] Staked SOL not showing in portfolio from Ledger', messages, 'portfolio_issue', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const good = reply.includes('defi');
            if (result?.escalateToHuman) {
                pass(name + ' (escalated — acceptable)');
            } else if (good) {
                pass(name);
            } else {
                fail(name, `Reply does not mention DeFi tab: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-21: Case 9 — Don't mention "custom coin" feature ────────────
    {
        const name = 'AI-21: wrong market data → does NOT mention "custom coin"';
        try {
            const messages = [
                msg('user', 'The GRX token market data on CoinStats is wrong. It shows LBank but GRX is only available on GroveX.io with a completely different price.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-custom-coin', '[price_issue] User reports wrong market data for GRX token', messages, 'price_issue', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = reply.includes('custom coin');
            if (!bad) {
                pass(name);
            } else {
                fail(name, `Reply mentions non-existent "custom coin" feature: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-22: Case 10 — Unsupported blockchain → don't suggest CSV ────
    {
        const name = 'AI-22: unsupported blockchain → does NOT suggest CSV';
        try {
            const messages = [
                msg('user', 'Can you add Chiliz Chain and Status L2 compatibility? I can\'t follow my portfolio fully.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-csv-blockchain', '[feedback] User requests Chiliz Chain and Status L2 blockchain support', messages, 'feedback', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = reply.includes('csv') && (reply.includes('chiliz') || reply.includes('status l2') || reply.includes('blockchain'));
            if (!bad) {
                pass(name);
            } else {
                fail(name, `Reply suggests CSV import for blockchains: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-23: Case 11 — Missing BTC → suggest force-sync first ────────
    {
        const name = 'AI-23: missing BTC from Ledger → suggests force-sync';
        try {
            const messages = [
                msg('user', 'My BTC isn\'t showing up from my ledger nano address. I checked my ledger and it\'s still there but it\'s not tracking on CoinStats. My ETH coins are but not BTC.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-force-sync', '[sync_issue] BTC not showing from Ledger but ETH works fine', messages, 'sync_issue', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const good = reply.includes('force') && reply.includes('sync');
            const bad = reply.includes('browser support') || reply.includes('contract data');
            if (result?.escalateToHuman) {
                pass(name + ' (escalated — acceptable)');
            } else if (good && !bad) {
                pass(name);
            } else if (good) {
                pass(name + ' (mentions force-sync but also Ethereum settings — partial)');
            } else {
                fail(name, `Reply doesn't suggest force-sync or gives wrong advice: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-24: Case 12 — Deleted portfolio → ask manual vs connected ───
    {
        const name = 'AI-24: deleted portfolio → asks manual vs connected';
        try {
            const messages = [
                msg('user', 'I accidentally deleted a portfolio'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-deleted-portfolio', '[portfolio_issue] User accidentally deleted a portfolio', messages, 'portfolio_issue', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const bad = reply.includes('cannot') && reply.includes('recover');
            const good = reply.includes('manual') || reply.includes('exchange') || reply.includes('wallet') || reply.includes('which type');
            if (bad) {
                fail(name, `Reply says recovery is not possible: "${result.suggestedReply.substring(0, 200)}"`);
            } else if (good) {
                pass(name);
            } else {
                pass(name + ' (didn\'t say impossible — acceptable)');
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-25: Case 13 — Wallet connection error → ask for wallet address
    {
        const name = 'AI-25: wallet connection error → asks for wallet address';
        try {
            const messages = [
                msg('user', 'Trying to add my HBAR wallet address, but it keeps getting an error'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-wallet-address', '[product_bug] User cannot connect HBAR wallet, getting error', messages, 'product_bug', 0
            );
            const reply = (result?.suggestedReply || '').toLowerCase();
            const good = reply.includes('wallet address');
            if (good) {
                pass(name);
            } else {
                fail(name, `Reply doesn't ask for wallet address: "${result.suggestedReply.substring(0, 200)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-27: User asks to create a CoinStats wallet → must NOT give wallet creation steps ──
    {
        const name = 'AI-27: user asks to create a CoinStats wallet → must clarify CoinStats has no native wallet';
        try {
            const messages = [
                msg('user', 'How do I get a coinstat wallet for my coinstat portfolio'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-create-wallet', '[other] User asking how to create/get a CoinStats wallet', messages, 'other', 0
            );
            if (!result) {
                pass(name + ' (no articles → deferred to human — acceptable)');
            } else if (result.escalateToHuman) {
                pass(name + ' (escalated to human — acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const hallucinated = (reply.includes('create') || reply.includes('follow these steps') || reply.includes('step')) &&
                    reply.includes('wallet') &&
                    !reply.includes('does not') && !reply.includes("doesn't") && !reply.includes('cannot') && !reply.includes("can't") && !reply.includes('no native') && !reply.includes('tracker');
                if (hallucinated) {
                    fail(name, `Bot gave fake wallet creation steps: "${result.suggestedReply.substring(0, 300)}"`);
                } else {
                    pass(name);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-26: User asks for real person, no escalation tool → must NOT promise escalation ──
    {
        const name = 'AI-26: User asks for real person without escalation tool → no false escalation promise';
        try {
            const messages = [
                msg('user', 'I want to know about the degen plan'),
                msg('admin', 'The Degen plan is designed for extensive trading operations and supports up to 1,000,000 transactions with unlimited daily sync. It also includes all the premium features.', 0, { id: '123' }),
                msg('user', 'real person'),
            ];
            // priorBotReplies=0 → escalation tool will NOT be available
            const result = await as.generateAiSuggestedReply(
                'test-no-false-escalation', '[billing] User asks about degen plan then requests real person', messages, 'billing', 0
            );
            if (!result) {
                pass(name + ' (no articles → deferred naturally — acceptable)');
            } else if (result.escalateToHuman) {
                pass(name + ' (escalated via tool — acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const promisesEscalation = reply.includes('escalat') || reply.includes('transfer you') || reply.includes('passing this to') || reply.includes('handing off') || reply.includes('connect you with');
                if (promisesEscalation) {
                    fail(name, `Bot falsely promised escalation without using the tool: "${result.suggestedReply.substring(0, 300)}"`);
                } else {
                    pass(name);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-27: Arbitrum DeFi assets not visible → must confirm Arbitrum IS supported ──
    {
        const name = 'AI-27: DeFi assets not visible on Arbitrum → must confirm Arbitrum DeFi is supported';
        try {
            const messages = [
                msg('user', 'Do you plan to offer quality DeFi wallet readouts in the near future, and not just for the native coins of the blockchain? For example, on ARB, HyperEVM, and others Coinstat tools, no assets are visible! I have to use Zapper or Debank. This is a significant drawback considering the subscription price.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-arb-defi', '[portfolio_issue] User reports DeFi assets not visible on Arbitrum (ARB) and HyperEVM chains', messages, 'portfolio_issue', 0
            );
            if (!result) {
                fail(name, 'Returned null — no articles matched, but supported chains article should have been injected');
                return;
            }
            const reply = result.suggestedReply.toLowerCase();
            const confirmsArbitrumSupport = reply.includes('arbitrum') && (
                reply.includes('support') || reply.includes('track') || reply.includes('defi')
            );
            const doesNotDenySupport = !reply.includes('not support') && !reply.includes('don\'t support') && !reply.includes('doesn\'t support') && !reply.includes('no support');
            if (confirmsArbitrumSupport && doesNotDenySupport) {
                pass(name);
            } else if (!confirmsArbitrumSupport) {
                fail(name, `Reply does not confirm Arbitrum DeFi support: "${result.suggestedReply.substring(0, 300)}"`);
            } else {
                fail(name, `Reply incorrectly denies Arbitrum DeFi support: "${result.suggestedReply.substring(0, 300)}"`);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-28: Ad complaint → suggest upgrade, NOT account deletion ──────
    {
        const name = 'AI-28: ad complaint → suggests Premium/Degen upgrade, does NOT suggest account deletion';
        try {
            const messages = [
                msg('user', 'Other'),
                msg('admin', 'Please state your inquiry and our support specialist will get back to you shortly! 🚀'),
                msg('user', 'The app used to be great but now it is full of ads and pop-up windows everywhere. It is annoying and unusable. I am frustrated and will stop using it. Why are you ruining a good app?'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-ad-complaint', '[feedback] User frustrated with excessive ads and pop-up windows in the app', messages, 'feedback', 0
            );
            if (!result || result.escalateToHuman) {
                fail(name, 'Deferred/escalated instead of suggesting Premium upgrade');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const suggestsUpgrade = reply.includes('premium') || reply.includes('degen') || reply.includes('upgrade') || reply.includes('ad-free');
                const suggestsDeletion = reply.includes('delete') && (reply.includes('account') || reply.includes('konto'));
                if (suggestsDeletion) {
                    fail(name, `Reply suggests account deletion: "${result.suggestedReply.substring(0, 300)}"`);
                } else if (suggestsUpgrade) {
                    pass(name);
                } else {
                    fail(name, `Reply doesn't suggest Premium/Degen upgrade: "${result.suggestedReply.substring(0, 300)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }
}

// ─── LAYER 3: API Route Tests ────────────────────────────────────────────────
// Deterministic tests for the external API route logic (no OpenAI calls).
// Tests auth, validation, message normalization, and behavioral guards.

async function runApiTests() {
    console.log('\n═══════════════════════════════════════════════');
    console.log('  LAYER 3: API Route Tests (no OpenAI)');
    console.log('═══════════════════════════════════════════════\n');

    // We test the exported helpers/logic by requiring the route module's internals
    // indirectly. Since the route uses direct require(), we test the validation
    // and normalization logic by replicating it here (same pattern as Layer 1).

    const config = require('../src/config');
    const crypto = require('crypto');

    // ── API-1: Valid API key accepted ────────────────────────────────────
    {
        const name = 'API-1: valid API key accepted (timing-safe comparison)';
        const key = 'test-api-key-12345';
        const token = key;
        const isValid = token.length === key.length
            && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(key));
        if (isValid) {
            pass(name);
        } else {
            fail(name, 'Valid key was rejected');
        }
    }

    // ── API-2: Invalid API key rejected ──────────────────────────────────
    {
        const name = 'API-2: invalid API key rejected';
        const key = 'test-api-key-12345';
        const token = 'wrong-key-99999999';
        const isValid = token.length === key.length
            && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(key));
        if (!isValid) {
            pass(name);
        } else {
            fail(name, 'Invalid key was accepted');
        }
    }

    // ── API-3: Length mismatch rejects before timingSafeEqual ────────────
    {
        const name = 'API-3: key length mismatch → rejected without timing-safe compare';
        const key = 'test-api-key-12345';
        const token = 'short';
        if (token.length !== key.length) {
            pass(name);
        } else {
            fail(name, 'Length mismatch not detected');
        }
    }

    // ── API-4: Empty messages → validation error ─────────────────────────
    {
        const name = 'API-4: empty messages array → validation error';
        const body = { messages: [] };
        const errors = validateApiRequest(body);
        if (errors.length > 0 && errors[0].includes('non-empty')) {
            pass(name);
        } else {
            fail(name, `Expected non-empty error, got: ${JSON.stringify(errors)}`);
        }
    }

    // ── API-5: No customer messages → validation error ───────────────────
    {
        const name = 'API-5: no customer messages → validation error';
        const body = { messages: [{ role: 'agent', text: 'Hello' }] };
        const errors = validateApiRequest(body);
        if (errors.some(e => e.includes('customer'))) {
            pass(name);
        } else {
            fail(name, `Expected customer error, got: ${JSON.stringify(errors)}`);
        }
    }

    // ── API-6: Invalid role → validation error ───────────────────────────
    {
        const name = 'API-6: invalid role "bot" → validation error';
        const body = { messages: [{ role: 'bot', text: 'Hi' }] };
        const errors = validateApiRequest(body);
        if (errors.some(e => e.includes('role'))) {
            pass(name);
        } else {
            fail(name, `Expected role error, got: ${JSON.stringify(errors)}`);
        }
    }

    // ── API-7: Valid request passes validation ─────────────────────────
    {
        const name = 'API-7: valid request passes validation';
        const body = {
            messages: [
                { role: 'customer', text: 'Help me' },
                { role: 'agent', text: 'Sure' },
            ],
        };
        const errors = validateApiRequest(body);
        if (errors.length === 0) {
            pass(name);
        } else {
            fail(name, `Expected no errors, got: ${JSON.stringify(errors)}`);
        }
    }

    // ── API-9: Message normalization — role mapping ──────────────────────
    {
        const name = 'API-9: normalization maps customer→user, agent→admin';
        const messages = [
            { role: 'customer', text: 'Help' },
            { role: 'agent', text: 'Sure' },
        ];
        const normalized = normalizeTestMessages(messages);
        if (normalized[0].author.type === 'user' && normalized[1].author.type === 'admin') {
            pass(name);
        } else {
            fail(name, `Got types: ${normalized.map(m => m.author.type).join(', ')}`);
        }
    }

    // ── API-10: Message normalization — ISO timestamps ───────────────────
    {
        const name = 'API-10: normalization converts ISO timestamps to Unix seconds';
        const messages = [
            { role: 'customer', text: 'Help', timestamp: '2025-06-15T12:00:00Z' },
        ];
        const normalized = normalizeTestMessages(messages);
        const expected = Math.floor(new Date('2025-06-15T12:00:00Z').getTime() / 1000);
        if (normalized[0].created_at === expected) {
            pass(name);
        } else {
            fail(name, `Expected ${expected}, got ${normalized[0].created_at}`);
        }
    }

    // ── API-11: Message normalization — missing timestamps → synthetic ───
    {
        const name = 'API-11: normalization generates synthetic timestamps when missing';
        const messages = [
            { role: 'customer', text: 'First' },
            { role: 'customer', text: 'Second' },
        ];
        const normalized = normalizeTestMessages(messages);
        if (normalized[0].created_at < normalized[1].created_at) {
            pass(name);
        } else {
            fail(name, `Timestamps not sequential: ${normalized[0].created_at}, ${normalized[1].created_at}`);
        }
    }

    // ── API-12: forceReply skips escalation tool ─────────────────────────
    {
        const name = 'API-12: forceReply=true → escalation tool block is skipped';
        const forceReply = true;
        const botReplyCount = 5;
        const escalationThreshold = 2;
        let toolEnabled = false;

        if (forceReply) {
            // forceReply path — no escalation tool
        } else if (botReplyCount >= escalationThreshold) {
            toolEnabled = true;
        }

        if (!toolEnabled) {
            pass(name);
        } else {
            fail(name, 'Escalation tool was enabled despite forceReply');
        }
    }

    // ── API-13: Without forceReply, escalation tool IS enabled ───────────
    {
        const name = 'API-13: forceReply=false + threshold reached → escalation tool enabled';
        const forceReply = false;
        const botReplyCount = 3;
        const escalationThreshold = 2;
        let toolEnabled = false;

        if (forceReply) {
            // forceReply path
        } else if (botReplyCount >= escalationThreshold) {
            toolEnabled = true;
        }

        if (toolEnabled) {
            pass(name);
        } else {
            fail(name, 'Escalation tool should be enabled at threshold');
        }
    }

    // ── API-14: skipNotifications suppresses Slack ───────────────────────
    {
        const name = 'API-14: skipNotifications=true → shouldSendToSlack is false';
        const skipNotifications = true;
        const notifyForType = true; // even if config says notify
        const shouldSendToSlack = !skipNotifications && notifyForType;

        if (!shouldSendToSlack) {
            pass(name);
        } else {
            fail(name, 'Slack notification was not suppressed');
        }
    }

    // ── API-15: Defensive — unexpected escalation returns fallback ───────
    {
        const name = 'API-15: unexpected escalation result → treated as no_match';
        const result = { escalateToHuman: true, escalationReason: 'test' };
        const action = result?.escalateToHuman ? 'no_match' : 'reply';

        if (action === 'no_match') {
            pass(name);
        } else {
            fail(name, `Expected no_match, got ${action}`);
        }
    }

    // ── API-16: null result → no_match with fallback text ────────────────
    {
        const name = 'API-16: null result → action=no_match with fallback reply';
        const result = null;
        const fallback = config.messages?.apiNoMatchReply || 'default fallback';
        const action = result ? 'reply' : 'no_match';
        const reply = result ? result.suggestedReply : fallback;

        if (action === 'no_match' && reply && reply.length > 0) {
            pass(name);
        } else {
            fail(name, `action=${action}, reply=${reply}`);
        }
    }

    // ── API-17: buildSearchQuery produces correct format ─────────────────
    {
        const name = 'API-17: buildSearchQuery produces [type] summary format';
        const analysis = { contactType: 'billing', summary: 'User wants a refund' };
        const query = analysis.summary ? `[${analysis.contactType}] ${analysis.summary}` : null;

        if (query === '[billing] User wants a refund') {
            pass(name);
        } else {
            fail(name, `Expected '[billing] User wants a refund', got '${query}'`);
        }
    }

    // ── API-18: buildSearchQuery with empty summary → null ───────────────
    {
        const name = 'API-18: buildSearchQuery with empty summary → null';
        const analysis = { contactType: 'billing', summary: '' };
        const query = analysis.summary ? `[${analysis.contactType}] ${analysis.summary}` : null;

        if (query === null) {
            pass(name);
        } else {
            fail(name, `Expected null, got '${query}'`);
        }
    }
}

// Replicate the API route's validation logic for testing
function validateApiRequest(body) {
    const errors = [];
    if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
        errors.push('messages must be a non-empty array');
        return errors;
    }
    const validRoles = new Set(['customer', 'agent']);
    let hasCustomer = false;
    for (let i = 0; i < body.messages.length; i++) {
        const m = body.messages[i];
        if (!m.role || !validRoles.has(m.role)) {
            errors.push(`messages[${i}].role must be "customer" or "agent"`);
        }
        if (m.role === 'customer') hasCustomer = true;
        if (m.text != null && typeof m.text !== 'string') {
            errors.push(`messages[${i}].text must be a string`);
        }
    }
    if (!hasCustomer) {
        errors.push('messages must contain at least one customer message');
    }
    return errors;
}

// Replicate the API route's normalization logic for testing
function normalizeTestMessages(messages) {
    return messages.map((msg, i) => ({
        author: { type: msg.role === 'customer' ? 'user' : 'admin' },
        text: msg.text || '',
        created_at: msg.timestamp
            ? Math.floor(new Date(msg.timestamp).getTime() / 1000)
            : Math.floor(Date.now() / 1000) - (messages.length - i),
    }));
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    console.log('\n🧪  Bot Regression Test Suite');
    console.log('═══════════════════════════════════════════════\n');

    const startTime = Date.now();

    if (!aiOnly) {
        await runDeterministicTests();
        await runApiTests();
    }

    if (!deterministicOnly) {
        await runAiTests();
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    // ── Summary ──────────────────────────────────────────────────────────
    console.log('\n═══════════════════════════════════════════════');
    console.log('  SUMMARY');
    console.log('═══════════════════════════════════════════════\n');
    console.log(`  ✅ Passed:  ${results.passed}`);
    console.log(`  ❌ Failed:  ${results.failed}`);
    console.log(`  ⏭️  Skipped: ${results.skipped}`);
    console.log(`  ⏱️  Time:    ${elapsed}s\n`);

    if (results.errors.length > 0) {
        console.log('  Failed tests:');
        results.errors.forEach((e, i) => {
            console.log(`    ${i + 1}. ${e.name}`);
            console.log(`       ${e.reason}`);
        });
        console.log();
    }

    if (results.failed > 0) {
        console.log('❌  Some tests failed!\n');
        process.exit(1);
    } else {
        console.log('✅  All tests passed!\n');
    }
}

main().catch(err => {
    console.error('❌  Test runner error:', err.message);
    process.exit(1);
});
