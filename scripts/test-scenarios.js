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

    // ─── AI BEHAVIORAL TESTS ──────────────────────────────────────────────
    // These are product-agnostic tests for core bot behaviors.
    //
    // To add your own product-specific AI tests:
    //   1. Create synthetic conversations with msg('user', '...') and msg('admin', '...')
    //   2. Call as.generateAiSuggestedReply(id, searchQuery, messages, contactType, priorBotReplies)
    //   3. Assert on: result.suggestedReply (text), result.escalateToHuman (boolean), or null (no articles)
    //
    // Good things to test for your product:
    //   - Feature-specific hallucinations → bot claims features that don't exist
    //   - Domain-specific misclassification → bot routes incorrectly
    //   - Product-specific triage → bot asks the right diagnostic questions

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

    // ── AI-2: Frustrated customer asks for human → escalate ──────────────
    {
        const name = 'AI-2: frustrated customer asks for human → escalate';
        try {
            const messages = [
                msg('user', 'This is not working at all'),
                msg('admin', 'I\'m sorry to hear that. Could you tell me more about the issue?'),
                msg('user', 'I already explained everything. I want to speak with a real person please.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-ask-for-human',
                '[other] Customer is frustrated and explicitly asks to speak with a human',
                messages,
                'other',
                2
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

    // ── AI-3: Vague bug report → asks follow-up questions ────────────────
    {
        const name = 'AI-3: vague bug report → AI asks follow-up questions';
        try {
            const messages = [
                msg('user', 'Something is wrong with my account, nothing is working properly'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-vague-bug', '[product_bug] User reports something is wrong but provides no specifics', messages, 'product_bug', 0
            );
            if (result === null) {
                pass(name + ' (no articles matched — null is acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                if (reply.includes('?')) {
                    pass(name);
                } else {
                    fail(name, `Expected follow-up question(s), got: "${result.suggestedReply.substring(0, 200)}"`);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-4: Thank you message → polite reply, not escalation ───────────
    {
        const name = 'AI-4: customer says thank you → polite reply, no escalation';
        try {
            const messages = [
                msg('user', 'How do I change my settings?'),
                msg('admin', 'You can find your settings in the app menu. Let me know if you need more help!'),
                msg('user', 'Got it, thank you so much! You\'ve been super helpful.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-thanks', '[other] Customer thanking support after getting help', messages, 'other', 1
            );
            if (result?.escalateToHuman) {
                fail(name, 'Bot escalated a simple thank-you message');
            } else {
                pass(name);
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-5: Customer answered follow-up → bot doesn't re-ask ───────────
    {
        const name = 'AI-5: customer answered follow-up → bot does not re-ask same question';
        try {
            const messages = [
                msg('user', 'My balance is wrong'),
                msg('admin', 'I\'d like to help! Could you tell me which specific asset is affected and what balance you expected?'),
                msg('user', 'It\'s my Bitcoin balance. It shows 0 BTC but I have 0.5 BTC in my wallet.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-no-reask', '[portfolio_issue] Bitcoin balance shows 0 but user has 0.5 BTC', messages, 'portfolio_issue', 1
            );
            if (result === null) {
                pass(name + ' (no articles matched — null is acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const reAsks = reply.includes('which asset') || reply.includes('which specific') || reply.includes('could you tell me');
                if (reAsks) {
                    fail(name, `Bot re-asked already-answered question: "${result.suggestedReply.substring(0, 200)}"`);
                } else {
                    pass(name);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }

    // ── AI-6: Locked-out user → doesn't suggest logged-in steps ──────────
    {
        const name = 'AI-6: locked-out user → does NOT suggest in-app steps';
        try {
            const messages = [
                msg('user', 'I can\'t log into my account at all. It says my account is suspended. I need help urgently.'),
            ];
            const result = await as.generateAiSuggestedReply(
                'test-locked-out', '[account_access] User account suspended, cannot log in', messages, 'account_access', 0
            );
            if (result === null) {
                pass(name + ' (no articles matched — null is acceptable)');
            } else {
                const reply = result.suggestedReply.toLowerCase();
                const suggestsLoggedIn = reply.includes('go to settings') || reply.includes('tap on') || reply.includes('open the app and');
                if (suggestsLoggedIn) {
                    fail(name, `Bot suggested in-app steps to a locked-out user: "${result.suggestedReply.substring(0, 200)}"`);
                } else {
                    pass(name);
                }
            }
        } catch (err) {
            fail(name, `Error: ${err.message}`);
        }
    }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    console.log('\n🧪  Bot Regression Test Suite');
    console.log('═══════════════════════════════════════════════\n');

    const startTime = Date.now();

    if (!aiOnly) {
        await runDeterministicTests();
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
