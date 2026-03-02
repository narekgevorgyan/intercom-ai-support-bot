#!/usr/bin/env node

/**
 * Re-run the full analyze-conversation flow for a given Intercom conversation ID.
 * Calls analyzeAndSaveConversation directly (no running server needed).
 *
 * Usage:  node scripts/test-article-suggestion.js <conversationId> [--ignore-last-reply] [--dry-run]
 *
 * Options:
 *   --ignore-last-reply   Strip the last support agent reply so you can debug
 *                         conversations that have already been answered.
 *   --dry-run             Run analysis but don't save to MongoDB or send messages.
 */

const dotenv = require('dotenv');
dotenv.config();

const { MongoClient } = require('mongodb');
const config = require('../src/config');
const { fetchConversation } = require('../src/services/intercom');
const { extractMessages, analyzeConversation, generateSummaries } = require('../src/services/conversation');
const articleSearch = require('../src/services/articleSearch');

const args = process.argv.slice(2);
const ignoreLastReply = args.includes('--ignore-last-reply');
const dryRun = args.includes('--dry-run');
const conversationId = args.find(a => !a.startsWith('--'));

if (!conversationId) {
    console.error('Usage: node scripts/test-article-suggestion.js <conversationId> [--ignore-last-reply] [--dry-run]');
    process.exit(1);
}

async function main() {
    console.log(`\n🔍  Analyzing conversation ${conversationId}`);
    if (ignoreLastReply) console.log(`🔧  --ignore-last-reply: stripping trailing agent messages`);
    if (dryRun) console.log(`🏜️   --dry-run: will NOT save to MongoDB or send messages`);
    console.log('');

    const startTime = Date.now();

    // Connect to MongoDB (needed for existing conversation data like aiReplyTimestamps)
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    const db = client.db(config.database.name);

    try {
        // 1. Fetch conversation from Intercom
        console.log('📥  Fetching conversation from Intercom...');
        const conversation = await fetchConversation(conversationId);

        // 2. Extract messages
        let messages = extractMessages(conversation);
        console.log(`📨  Extracted ${messages.length} messages`);

        if (ignoreLastReply) {
            while (messages.length > 0 && messages[messages.length - 1].author?.type === 'admin') {
                messages.pop();
            }
            console.log(`🔧  After stripping trailing agent messages: ${messages.length} messages remain`);
        }

        // 3. Analyze
        console.log('🧠  Running analysis...');
        const analysis = await analyzeConversation(messages);
        console.log(`   Contact type: ${analysis.contactType}`);
        console.log(`   Sentiment:    ${analysis.sentiment} (${analysis.sentimentScore})`);
        console.log(`   Premium:      ${analysis.isPremiumUser}`);
        console.log(`   Attention:    ${analysis.requiresAttention}`);
        console.log(`   Summary:      ${analysis.summary}`);

        // 4. Generate summaries
        console.log('\n📝  Generating summaries...');
        const summaries = await generateSummaries(messages);
        console.log(`   Short: ${summaries.short_summary}`);

        // 5. Generate AI reply
        const searchQuery = analysis.summary
            ? `[${analysis.contactType}] ${analysis.summary}`
            : null;

        let aiSuggestedReply = null;
        const ctConfig = config.contactTypes.find(ct => ct.id === analysis.contactType);

        if (ctConfig?.skipAiReply) {
            console.log(`\n⏭️   Contact type "${analysis.contactType}" has skipAiReply=true — no AI reply`);
        } else if (ctConfig?.staticReply) {
            console.log(`\n📋  Contact type "${analysis.contactType}" has a static reply`);
            console.log(`   ${ctConfig.staticReply.substring(0, 150)}...`);
        } else if (searchQuery) {
            console.log('\n🤖  Generating AI reply...');
            articleSearch.init();

            const existing = await db.collection('conversations').findOne({ id: conversationId });
            const escalationLookbackDays = config.behavior.escalationLookbackDays;
            const escalationCutoff = new Date(Date.now() - escalationLookbackDays * 24 * 60 * 60 * 1000);
            const priorBotReplies = (existing?.aiReplyTimestamps || [])
                .filter(ts => new Date(ts) >= escalationCutoff).length;

            console.log(`   Prior bot replies (last ${escalationLookbackDays}d): ${priorBotReplies}`);

            aiSuggestedReply = await articleSearch.generateAiSuggestedReply(
                conversationId, searchQuery, messages, analysis.contactType, priorBotReplies
            );

            if (aiSuggestedReply?.escalateToHuman) {
                console.log(`\n🚨  AI chose to escalate: ${aiSuggestedReply.escalationReason}`);
            } else if (aiSuggestedReply?.suggestedReply) {
                console.log(`\n💬  AI Suggested Reply:\n`);
                console.log(`   ${aiSuggestedReply.suggestedReply.split('\n').join('\n   ')}`);

                if (aiSuggestedReply.matchedArticles?.length > 0) {
                    console.log(`\n📚  Matched articles:`);
                    aiSuggestedReply.matchedArticles.forEach((a, i) => {
                        console.log(`   ${i + 1}. ${a.title} (score: ${a.score?.toFixed(3) || 'injected'})`);
                    });
                }
            } else {
                console.log(`\n⏭️   No AI reply generated (no articles matched)`);
            }
        }

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(`\n✅  Done (${elapsed}s)\n`);

    } finally {
        await client.close();
    }
}

main().catch(err => {
    console.error('❌  Error:', err.message);
    process.exit(1);
});
