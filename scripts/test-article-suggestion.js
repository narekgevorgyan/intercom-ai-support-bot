#!/usr/bin/env node

/**
 * Test the full analyze-conversation flow for a given Intercom conversation ID.
 * Simply calls the /analyze-conversation/:id endpoint on the running server.
 *
 * Usage:  node scripts/test-article-suggestion.js <conversationId> [--ignore-last-reply]
 *
 * Options:
 *   --ignore-last-reply   Strip the last support agent reply so you can debug
 *                         conversations that have already been answered.
 *
 * Requires: The server to be running (e.g. via ./start.sh)
 */

const args = process.argv.slice(2);
const ignoreLastReply = args.includes('--ignore-last-reply');
const conversationId = args.find(a => !a.startsWith('--'));

if (!conversationId) {
    console.error('Usage: node scripts/test-article-suggestion.js <conversationId> [--ignore-last-reply]');
    process.exit(1);
}

const PORT = process.env.PORT || 3001;
const BASE_URL = `http://localhost:${PORT}`;

async function main() {
    const params = ignoreLastReply ? '?ignoreLastReply=true' : '';
    const url = `${BASE_URL}/analyze-conversation/${conversationId}${params}`;

    if (ignoreLastReply) {
        console.log(`\n🔧  --ignore-last-reply: will strip trailing agent messages before analysis`);
    }
    console.log(`\n🔍  Calling ${url}\n`);

    const startTime = Date.now();
    const response = await fetch(url);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const data = await response.json();

    if (!response.ok) {
        console.error(`❌  Server returned ${response.status}:`);
        console.error(JSON.stringify(data, null, 2));
        process.exit(1);
    }

    const { analysis, aiSuggestedReply } = data.data;

    console.log(`✅  Analysis complete (${elapsed}s)\n`);
    console.log(`   Contact type: ${analysis.contactType}`);
    console.log(`   Sentiment:    ${analysis.sentiment} (${analysis.sentimentScore})`);
    console.log(`   Summary:      ${analysis.summary}`);

    if (aiSuggestedReply) {
        console.log(`\n📝  AI Suggested Reply:\n`);
        console.log(`   ${aiSuggestedReply.suggestedReply.split('\n').join('\n   ')}`);

        if (aiSuggestedReply.matchedArticles && aiSuggestedReply.matchedArticles.length > 0) {
            console.log(`\n📚  Matched articles:`);
            aiSuggestedReply.matchedArticles.forEach((a, i) => {
                console.log(`   ${i + 1}. ${a.title} (score: ${a.score})`);
            });
        }
    } else {
        console.log(`\n⏭️   No AI suggested reply generated`);
        if (analysis.contactType === 'partnership_offer') {
            console.log(`   (partnership offers are skipped)`);
        }
    }

    console.log('');
}

main().catch(err => {
    console.error('❌  Error:', err.message);
    process.exit(1);
});
