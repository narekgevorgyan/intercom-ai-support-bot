#!/usr/bin/env node

/**
 * Submit feedback on an AI suggested reply for a given conversation.
 *
 * Usage:
 *   node scripts/submit-feedback.js <conversationId> "Your correction/explanation here"
 *
 * Example:
 *   node scripts/submit-feedback.js 12345 "The reply should mention that we support feature X now. The article is outdated."
 */

const dotenv = require('dotenv');
dotenv.config();

const { MongoClient } = require('mongodb');
const articleSearch = require('../src/services/articleSearch');

const conversationId = process.argv[2];
const correction = process.argv[3];

if (!conversationId || !correction) {
    console.error('Usage: node scripts/submit-feedback.js <conversationId> "correction explanation"');
    console.error('');
    console.error('Example:');
    console.error('  node scripts/submit-feedback.js 215473041092985 "The reply was wrong because..."');
    process.exit(1);
}

const ACTION_LABELS = {
    create_article: '📝 Create New Article',
    update_article: '✏️  Update Existing Article',
    update_prompt: '🔧 Update System Prompt',
    skip_query: '🚫 Skip This Query Type',
};

function printResult(result) {
    const label = ACTION_LABELS[result.action] || result.action;

    console.log('\n' + '═'.repeat(60));
    console.log(`  ${label}`);
    console.log(`  Confidence: ${(result.confidence * 100).toFixed(0)}%`);
    console.log('═'.repeat(60));
    console.log(`\n📋 Reasoning:\n   ${result.reasoning}`);

    const s = result.suggestion;
    console.log('');

    switch (result.action) {
        case 'create_article':
            console.log(`📄 Suggested Title: ${s.title}`);
            console.log(`📁 Category: ${s.category}`);
            console.log(`\n📝 Content Outline:\n${indent(s.contentOutline)}`);
            break;

        case 'update_article':
            console.log(`📄 Article to Update: ${s.articleTitle}`);
            console.log(`\n❌ What's Wrong:\n${indent(s.whatIsWrong)}`);
            console.log(`\n✅ Suggested Changes:\n${indent(s.suggestedChanges)}`);
            break;

        case 'update_prompt':
            console.log(`❌ Issue:\n${indent(s.issue)}`);
            console.log(`\n✅ Prompt Rule to Add:\n${indent(s.promptRule)}`);
            break;

        case 'skip_query':
            console.log(`🔍 Query Pattern:\n${indent(s.queryPattern)}`);
            console.log(`\n💡 Reason:\n${indent(s.reason)}`);
            break;
    }

    console.log('\n' + '─'.repeat(60));
    console.log('💾 Saved to MongoDB (ai_feedback collection, status: pending)');
    console.log('─'.repeat(60) + '\n');
}

function indent(text) {
    return text.split('\n').map(line => `   ${line}`).join('\n');
}

async function main() {
    // Load article embeddings
    articleSearch.init();

    // Connect to MongoDB
    const uri = process.env.MONGODB_URI;
    if (!uri) {
        throw new Error('MONGODB_URI environment variable is missing');
    }

    console.log('\n🔌 Connecting to MongoDB…');
    const client = new MongoClient(uri);
    await client.connect();
    const config = require('../src/config');
    const db = client.db(config.database.name);

    console.log(`📨 Processing feedback for conversation ${conversationId}…`);
    console.log(`   Correction: "${correction.substring(0, 100)}${correction.length > 100 ? '…' : ''}"`);

    try {
        const result = await articleSearch.processFeedback(conversationId, correction, db);
        printResult(result);
    } finally {
        await client.close();
    }
}

main().catch(err => {
    console.error(`\n❌ Error: ${err.message}`);
    process.exit(1);
});
