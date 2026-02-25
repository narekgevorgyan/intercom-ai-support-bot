#!/usr/bin/env node
/**
 * Debug script: fetch conversation from Intercom + MongoDB and show message timeline
 * Usage: node scripts/debug-conversation.js <conversationId>
 */

const dotenv = require('dotenv');
const { MongoClient } = require('mongodb');
const axios = require('axios');

dotenv.config();

const conversationId = process.argv[2];
if (!conversationId) {
    console.error('Usage: node scripts/debug-conversation.js <conversationId>');
    process.exit(1);
}

const intercom = axios.create({
    baseURL: 'https://api.intercom.io',
    headers: {
        Authorization: `Bearer ${process.env.INTERCOM_ACCESS_TOKEN}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Intercom-Version': '2.12',
    },
});

async function main() {
    // ─── 1. Fetch from Intercom ──────────────────────────────────────────────
    console.log(`\n${'═'.repeat(80)}`);
    console.log(`  INTERCOM DATA for conversation ${conversationId}`);
    console.log(`${'═'.repeat(80)}\n`);

    let intercomData;
    try {
        const resp = await intercom.get(`/conversations/${conversationId}`, {
            params: { display_as: 'plaintext' },
        });
        intercomData = resp.data;
    } catch (err) {
        console.error('❌ Intercom fetch failed:', err.response?.data || err.message);
        process.exit(1);
    }

    // Show conversation metadata
    console.log('State:', intercomData.state);
    console.log('Created:', new Date(intercomData.created_at * 1000).toISOString());
    console.log('Updated:', new Date(intercomData.updated_at * 1000).toISOString());
    console.log('Assignee:', intercomData.assignee?.name || intercomData.assignee?.id || 'unassigned');
    console.log('Tags:', (intercomData.tags?.tags || []).map(t => t.name).join(', ') || 'none');

    // Show all messages (source + conversation_parts)
    console.log(`\n--- MESSAGE TIMELINE (from Intercom) ---\n`);

    const messages = [];

    // Source message
    if (intercomData.source?.body) {
        messages.push({
            idx: 0,
            type: intercomData.source.author?.type || 'user',
            name: intercomData.source.author?.name || '?',
            text: intercomData.source.body?.substring(0, 300),
            time: new Date(intercomData.created_at * 1000).toISOString(),
            part_type: intercomData.source.delivered_as || 'message',
        });
    }

    // Conversation parts
    const parts = intercomData.conversation_parts?.conversation_parts || [];
    parts.forEach((part, i) => {
        messages.push({
            idx: i + 1,
            type: part.author?.type || '?',
            name: part.author?.name || '?',
            text: part.body?.substring(0, 300) || '(no body)',
            time: new Date(part.created_at * 1000).toISOString(),
            part_type: part.part_type,
            hasBody: !!part.body,
        });
    });

    messages.forEach(m => {
        const icon = m.type === 'user' ? '👤' : m.type === 'admin' ? '🤖' : '📎';
        console.log(`${icon} [${m.time}] ${m.type}/${m.name} (${m.part_type})${m.hasBody === false ? ' [NO BODY]' : ''}`);
        if (m.text && m.text !== '(no body)') {
            console.log(`   "${m.text}"`);
        }
        console.log();
    });

    // Count user messages specifically
    const userMessages = messages.filter(m => m.type === 'user' && m.hasBody !== false);
    console.log(`\n📊 Total parts: ${messages.length}, User messages with body: ${userMessages.length}`);

    // ─── 2. Fetch from MongoDB ───────────────────────────────────────────────
    console.log(`\n${'═'.repeat(80)}`);
    console.log(`  MONGODB DATA for conversation ${conversationId}`);
    console.log(`${'═'.repeat(80)}\n`);

    let client;
    try {
        client = new MongoClient(process.env.MONGODB_URI);
        await client.connect();
        const config = require('../src/config');
        const db = client.db(config.database.name);

        const doc = await db.collection('conversations').findOne({ id: conversationId });
        if (!doc) {
            console.log('❌ Conversation NOT FOUND in MongoDB');
        } else {
            console.log('last_synced_at:', doc.last_synced_at);
            console.log('message_count:', doc.message_count);
            console.log('analysis:', JSON.stringify(doc.analysis, null, 2));
            console.log('summaries:', JSON.stringify(doc.summaries, null, 2));
            console.log('aiSuggestedReply:', doc.aiSuggestedReply ? {
                suggestedReply: doc.aiSuggestedReply.suggestedReply?.substring(0, 200) + '…',
                articleTitle: doc.aiSuggestedReply.articleTitle,
                generated_at: doc.aiSuggestedReply.generated_at,
            } : null);

            // Show saved messages
            if (doc.messages) {
                console.log(`\n--- SAVED MESSAGES (${doc.messages.length}) ---\n`);
                doc.messages.forEach((m, i) => {
                    const icon = m.author?.type === 'user' ? '👤' : '🤖';
                    console.log(`${icon} [${i}] ${m.author?.type}/${m.author?.name} — "${(m.text || '').substring(0, 200)}"`);
                });
            }
        }

        // Also check slack_notifications
        const notifications = await db.collection('slack_notifications')
            .find({ conversationId })
            .sort({ notified_at: -1 })
            .toArray();
        console.log(`\n--- SLACK NOTIFICATIONS (${notifications.length}) ---`);
        notifications.forEach(n => {
            console.log(`  ${n.notified_at} — ${n.analysis?.summary || '?'}`);
        });

    } catch (err) {
        console.error('❌ MongoDB error:', err.message);
    } finally {
        if (client) await client.close();
    }
}

main().catch(console.error);
