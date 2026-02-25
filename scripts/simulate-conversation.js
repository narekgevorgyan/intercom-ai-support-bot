#!/usr/bin/env node

/**
 * Simulate the AI reply flow for a conversation, turn by turn.
 *
 * Fetches the conversation from Intercom, splits it into turns (each ending
 * with a customer message), and replays each turn through the AI reply model
 * to see what the bot would do: reply with text or call escalate_to_human.
 *
 * Usage:
 *   node scripts/simulate-conversation.js <conversationId>
 *
 * Options:
 *   --all-turns    Show ALL turns (default: only turns where bot would reply)
 *   --dry-run      Don't call OpenAI, just show the turns that would be sent
 *
 * Requires: .env with INTERCOM_ACCESS_TOKEN and OPENAI_API_KEY
 */

const dotenv = require('dotenv');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const OpenAI = require('openai');
const { parseHtmlBody } = require('../src/services/conversation');
const config = require('../src/config');

dotenv.config();

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── CLI args ────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const showAllTurns = args.includes('--all-turns');
const dryRun = args.includes('--dry-run');
const conversationId = args.find(a => !a.startsWith('--'));

if (!conversationId) {
    console.error('Usage: node scripts/simulate-conversation.js <conversationId> [--all-turns] [--dry-run]');
    process.exit(1);
}

// ─── Load system prompt + article embeddings ─────────────────────────────────

const REPLY_PROMPT_PATH = path.join(__dirname, '..', 'src', 'prompts', 'reply-base.txt');
const EMBEDDINGS_PATH = path.join(__dirname, '..', 'src', 'data', 'article_embeddings.json');
const ARTICLES_DIR = path.join(__dirname, '..', 'src', 'support_articles');

// Build system prompt from base template + config (mirrors articleSearch.js)
function getSystemPrompt() {
    const baseTemplate = fs.readFileSync(REPLY_PROMPT_PATH, 'utf-8').trim();
    const customRules = config.prompts.replyCustomRules;
    const customRulesBlock = customRules.length > 0
        ? '\n' + customRules.map(rule => `- ${rule}`).join('\n')
        : '';
    return baseTemplate
        .replace(/\{\{COMPANY_NAME\}\}/g, config.company.name)
        .replace('{{CUSTOM_RULES}}', customRulesBlock);
}

const systemPrompt = getSystemPrompt();
const articleEmbeddings = JSON.parse(fs.readFileSync(EMBEDDINGS_PATH, 'utf-8'));

// ─── Intercom client ─────────────────────────────────────────────────────────

const intercom = axios.create({
    baseURL: 'https://api.intercom.io',
    headers: {
        Authorization: `Bearer ${process.env.INTERCOM_ACCESS_TOKEN}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Intercom-Version': '2.12',
    },
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function cosineSimilarity(a, b) {
    let dot = 0, magA = 0, magB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        magA += a[i] * a[i];
        magB += b[i] * b[i];
    }
    return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

async function findRelevantArticles(query, topK = 3) {
    const embResponse = await openai.embeddings.create({
        model: config.models.embedding,
        input: query,
    });
    const queryEmbedding = embResponse.data[0].embedding;

    const scored = articleEmbeddings
        .map(article => ({
            ...article,
            score: cosineSimilarity(queryEmbedding, article.embedding),
        }))
        .filter(a => a.score >= config.behavior.similarityThreshold)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);

    return scored;
}

function formatHistory(messages) {
    return messages.map(m => {
        const role = (m.type === 'user' || m.type === 'lead') ? 'Customer' : 'Support Agent';
        return `[${role}]: ${m.text}`;
    }).join('\n');
}

// ─── Fetch and parse conversation ────────────────────────────────────────────

async function fetchConversation(id) {
    const resp = await intercom.get(`/conversations/${id}`);
    return resp.data;
}

function extractMessages(conv) {
    const messages = [];

    // Source message
    if (conv.source?.body) {
        const { text, imageUrls } = parseHtmlBody(conv.source.body);
        messages.push({
            type: conv.source.author?.type || 'user',
            name: conv.source.author?.name || '?',
            text,
            imageUrls,
            time: conv.created_at,
            isAiReply: false,
        });
    }

    // Track whether we've seen a custom_action_started — messages from the bot
    // before this point are Intercom workflow prompts, not our AI replies.
    let seenCustomAction = false;
    const botAdminId = process.env.INTERCOM_ADMIN_ID;

    const parts = conv.conversation_parts?.conversation_parts || [];
    for (const part of parts) {
        if (part.part_type === 'custom_action_started') {
            seenCustomAction = true;
            continue;
        }
        if (!part.body) continue;
        // Skip non-message parts
        if (['assignment', 'default_assignment',
            'custom_action_finished', 'conversation_attribute_updated_by_admin',
            'language_detection_details', 'attribute_collected',
            'operator_workflow_event'].includes(part.part_type)) continue;

        const { text, imageUrls } = parseHtmlBody(part.body);
        const isBotAdmin = String(part.author?.id) === String(botAdminId);
        messages.push({
            type: part.author?.type || '?',
            name: part.author?.name || '?',
            text,
            imageUrls,
            time: part.created_at,
            partType: part.part_type,
            // Only mark as an AI reply if it's from our bot admin AND after the
            // workflow action fired (i.e., not an Intercom workflow prompt)
            isAiReply: isBotAdmin && seenCustomAction,
        });
    }

    return messages;
}

/**
 * Split messages into "turns" — each turn ends after a customer message.
 * Returns an array of message arrays, each representing cumulative history
 * up to that customer reply.
 */
function splitIntoTurns(messages) {
    const turns = [];
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.type === 'user' || msg.type === 'lead') {
            turns.push(messages.slice(0, i + 1));
        }
    }
    return turns;
}

// ─── Escalation tool definition ──────────────────────────────────────────────

const escalationTool = {
    type: 'function',
    function: {
        name: 'escalate_to_human',
        description: 'Hand this conversation to a human support teammate. Call this tool instead of replying when: (1) the customer is visibly frustrated or upset, (2) the customer explicitly asks for a human, (3) you have already asked clarifying questions and the customer answered but the issue is still unresolved — do NOT keep asking more questions.',
        parameters: {
            type: 'object',
            properties: {
                reason: {
                    type: 'string',
                    description: 'Brief reason for escalation',
                },
            },
            required: ['reason'],
        },
    },
};

// ─── Simulate a single turn ──────────────────────────────────────────────────

async function simulateTurn(turnMessages, turnIdx, totalTurns) {
    // Only count messages that are actual AI replies (not workflow prompts)
    const botReplyCount = turnMessages.filter(m => m.isAiReply).length;

    const lastCustomerMsg = [...turnMessages].reverse().find(m =>
        m.type === 'user' || m.type === 'lead'
    );

    // Collect image URLs from customer messages
    const customerImageUrls = [];
    for (const m of turnMessages) {
        if ((m.type === 'user' || m.type === 'lead') && m.imageUrls?.length > 0) {
            customerImageUrls.push(...m.imageUrls);
        }
    }

    // Build history with image annotations
    const historyLines = turnMessages.map(m => {
        const role = (m.type === 'user' || m.type === 'lead') ? 'Customer' : 'Support Agent';
        let text = m.text || '';
        const imgs = m.imageUrls || [];
        if ((m.type === 'user' || m.type === 'lead') && imgs.length > 0) {
            const label = imgs.length === 1
                ? '[Customer attached an image/screenshot — visible below]'
                : `[Customer attached ${imgs.length} images/screenshots — visible below]`;
            text = text ? `${label}\n${text}` : label;
        }
        return `[${role}]: ${text}`;
    }).join('\n');

    // Find relevant articles based on last customer message
    const articles = await findRelevantArticles(lastCustomerMsg.text);
    const articlesContext = articles.map((a, i) => {
        const articlePath = path.join(ARTICLES_DIR, a.filePath);
        let content = '(could not read)';
        try { content = fs.readFileSync(articlePath, 'utf-8'); } catch (_) { }
        return `### Article ${i + 1}: ${a.title}\n**URL:** ${a.url}\n**Relevance score: ${a.score.toFixed(3)}**\n\n${content}`;
    }).join('\n\n---\n\n');

    const userTextContent = `## Support Articles (${articles.length} matched)\n\n${articlesContext || '(no articles matched)'}\n\n---\n\n## Conversation History\n\n${historyLines}\n\n---\n\n## Topic Summary\n\nCustomer message: ${lastCustomerMsg.text}`;

    // Build multi-part content if customer attached images
    let userContent;
    if (customerImageUrls.length > 0) {
        const imagesToSend = customerImageUrls.slice(-4);
        userContent = [
            { type: 'text', text: userTextContent },
            ...imagesToSend.map(url => ({
                type: 'image_url',
                image_url: { url, detail: 'low' },
            })),
        ];
    } else {
        userContent = userTextContent;
    }

    const gptOptions = {
        model: config.models.reply,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
        ],
        max_tokens: 600,
        temperature: 0.3,
    };

    // Escalation tool gating — mirrors articleSearch.js logic
    const noArticlesMatched = articles.length === 0;
    const escalationThreshold = config.behavior.defaultEscalationThreshold;
    let toolStatus = '⚪ DISABLED';
    if (botReplyCount >= escalationThreshold) {
        gptOptions.tools = [escalationTool];
        gptOptions.tool_choice = 'auto';
        gptOptions.messages[1].content += `\n\n---\n\n**⚠️ IMPORTANT: This conversation already has ${botReplyCount} bot replies. If you cannot provide a concrete, actionable solution from the articles above, you MUST call the escalate_to_human tool. Do NOT ask the customer any more questions — they have already provided enough details. A human teammate will investigate.**`;
        toolStatus = '🟢 ENABLED+NUDGE';
    } else if (noArticlesMatched) {
        gptOptions.tools = [escalationTool];
        gptOptions.tool_choice = 'auto';
        toolStatus = '🟡 ENABLED (no articles)';
    }

    // Header
    const imgInfo = customerImageUrls.length > 0 ? `  |  🖼️ ${customerImageUrls.length} image(s)` : '';
    console.log(`${'═'.repeat(70)}`);
    console.log(`  TURN ${turnIdx + 1}/${totalTurns}  |  ${botReplyCount} bot replies  |  tool ${toolStatus}  |  ${articles.length} articles matched${imgInfo}`);
    console.log(`${'═'.repeat(70)}`);
    console.log(`  Customer: "${lastCustomerMsg.text}"`);

    if (articles.length > 0) {
        console.log(`  Articles: ${articles.map(a => `"${a.title}" (${a.score.toFixed(3)})`).join(', ')}`);
    }

    if (dryRun) {
        console.log(`  [DRY RUN — skipping OpenAI call]`);
        console.log();
        return;
    }

    const resp = await openai.chat.completions.create(gptOptions);
    const choice = resp.choices[0];

    if (choice.finish_reason === 'tool_calls' || choice.message.tool_calls?.length > 0) {
        const tc = choice.message.tool_calls[0];
        let reason = 'No reason provided';
        try { reason = JSON.parse(tc.function.arguments).reason; } catch (_) { }
        console.log(`\n  🚨 ESCALATED TO HUMAN`);
        console.log(`  Reason: ${reason}`);
    } else {
        const reply = choice.message.content?.trim() || '(empty)';
        console.log(`\n  💬 AI REPLY:`);
        console.log(`  ${reply.split('\n').join('\n  ')}`);
    }
    console.log();
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    console.log(`\n🔍  Fetching conversation ${conversationId} from Intercom...\n`);

    const conv = await fetchConversation(conversationId);
    const messages = extractMessages(conv);

    console.log(`📨  ${messages.length} messages extracted`);
    console.log(`👤  Customer: ${conv.source?.author?.name || conv.source?.author?.email || 'unknown'}`);
    console.log(`📋  State: ${conv.state} | Assignee: ${conv.assignee?.name || 'unassigned'}\n`);

    const turns = splitIntoTurns(messages);

    if (turns.length === 0) {
        console.log('❌  No customer messages found in conversation');
        process.exit(1);
    }

    console.log(`🔄  ${turns.length} turn(s) to simulate${showAllTurns ? ' (showing all)' : ' (showing all by default)'}\n`);

    for (let i = 0; i < turns.length; i++) {
        await simulateTurn(turns[i], i, turns.length);
    }

    console.log('✅  Simulation complete\n');
}

main().catch(err => {
    console.error('❌  Error:', err.response?.data || err.message);
    process.exit(1);
});
