const { WebClient } = require('@slack/web-api');
const dotenv = require('dotenv');
const config = require('../config');

// Load environment variables
dotenv.config();

// Validate Slack credentials
if (!process.env.SLACK_BOT_TOKEN) {
    throw new Error('SLACK_BOT_TOKEN environment variable is missing');
}

if (!process.env.SLACK_CHANNEL_ID) {
    throw new Error('SLACK_CHANNEL_ID environment variable is missing');
}

// Initialize Slack client
const slack = new WebClient(process.env.SLACK_BOT_TOKEN);

async function sendSlackNotification(conversationId, summary, notificationType, additionalInfo, channelOverride = null) {
    try {
        // Validate inputs
        if (!conversationId) {
            console.warn('No conversation ID provided for Slack notification');
            return;
        }

        // Determine emoji and color based on notification type
        let emoji = '🚨';
        let color = '#FF6B6B'; // Red default

        if (notificationType.includes('Feedback')) {
            emoji = '💡';
            color = '#4ECDC4'; // Teal
        } else if (notificationType.includes('Bug')) {
            emoji = '🐛';
            color = '#FF8C42'; // Orange
        } else if (notificationType.includes('Sync')) {
            emoji = '🔄';
            color = '#FFE66D'; // Yellow
        } else if (notificationType.includes('Portfolio')) {
            emoji = '📊';
            color = '#95E1D3'; // Light green
        }

        const message = {
            channel: channelOverride || process.env.SLACK_CHANNEL_ID,
                    text: `${emoji} ${notificationType}`,
            attachments: [
                {
                    color: color,
                    blocks: [
                        {
                            type: "section",
                            text: {
                                type: "mrkdwn",
                                text: `*${notificationType}*\n\n<https://app.intercom.com/a/apps/${config.intercom.appId}/conversations/${conversationId}|${summary}>`
                            }
                        },
                        {
                            type: "context",
                            elements: [
                                {
                                    type: "mrkdwn",
                                    text: additionalInfo || 'No additional info'
                                }
                            ]
                        }
                    ]
                }
            ]
        };

        // Test Slack connection first
        try {
            await slack.auth.test();
        } catch (authError) {
            console.error('Slack authentication failed:', authError.message);
            throw new Error('Slack authentication failed. Please check your SLACK_BOT_TOKEN.');
        }

        // Send the message
        const result = await slack.chat.postMessage(message);
        console.log('Slack notification sent successfully:', result.ts);
        return result;
    } catch (error) {
        console.error('Error sending Slack notification:', error.message);
        // Don't throw the error to prevent it from affecting the main conversation flow
        return {
            success: false,
            error: error.message
        };
    }
}

// Add a function to test Slack connection
async function testSlackConnection() {
    try {
        const authTest = await slack.auth.test();
        console.log('Slack connection successful:', authTest.bot_id);
        return true;
    } catch (error) {
        console.error('Slack connection test failed:', error.message);
        return false;
    }
}

async function sendDailyAnalytics(analytics) {
    try {
        const message = {
            channel: process.env.SLACK_CHANNEL_ID,
            text: "📊 Daily Support Analytics Report",
            blocks: [
                {
                    type: "header",
                    text: {
                        type: "plain_text",
                        text: "📊 Daily Support Analytics Report",
                        emoji: true
                    }
                },
                {
                    type: "section",
                    text: {
                        type: "mrkdwn",
                        text: analytics.summary
                    }
                },
                {
                    type: "context",
                    elements: [
                        {
                            type: "mrkdwn",
                            text: `Generated at ${new Date().toLocaleString()}`
                        }
                    ]
                }
            ]
        };

        const result = await slack.chat.postMessage(message);
        return result;
    } catch (error) {
        console.error('Error sending daily analytics to Slack:', error);
        throw error;
    }
}

// Dedicated Slack channel for AI suggested replies (from config, falls back to env)
const AI_REPLIES_CHANNEL_ID = config.slack.aiRepliesChannelId || process.env.SLACK_CHANNEL_ID;

// Dedicated Slack channel for bug reports (from config, falls back to env override)
const BUG_REPORTS_CHANNEL_ID = config.slack.bugReportsChannelId || process.env.SLACK_BUG_CHANNEL_ID || null;

// Cache bot user ID for mention detection
let botUserId = null;

/**
 * Get the bot's Slack user ID (cached after first call).
 */
async function getBotUserId() {
    if (botUserId) return botUserId;
    try {
        const authResult = await slack.auth.test();
        botUserId = authResult.user_id;
        return botUserId;
    } catch (err) {
        console.error('Failed to get bot user ID:', err.message);
        return null;
    }
}

/**
 * Send an AI suggested reply to the dedicated Slack channel for review.
 * Returns the Slack message ts for thread tracking.
 * @param {string} conversationId - Intercom conversation ID
 * @param {object} suggestion - { suggestedReply, articleTitle, articleUrl, similarityScore }
 * @param {object} [analysis] - Optional analysis object with summary and contactType
 */
async function sendAiSuggestedReply(conversationId, suggestion, analysis) {
    try {
        if (!conversationId || !suggestion) {
            console.warn('Missing data for AI suggested reply Slack message');
            return;
        }

        const { suggestedReply } = suggestion;

        // Truncate reply for Slack if very long
        const displayReply = suggestedReply.length > 1500
            ? suggestedReply.substring(0, 1500) + '…'
            : suggestedReply;

        // Build analysis context line if available
        const analysisLine = analysis
            ? `*Contact type:* \`${analysis.contactType}\`\n*Summary:* ${analysis.summary}`
            : null;

        const blocks = [
            {
                type: "section",
                text: {
                    type: "mrkdwn",
                    text: `*🤖 AI Suggested Reply*\n\n*Conversation:* <https://app.intercom.com/a/apps/${config.intercom.appId}/conversations/${conversationId}|Open in Intercom>`
                }
            },
        ];

        // Add analysis summary + contact type if available
        if (analysisLine) {
            blocks.push({
                type: "section",
                text: {
                    type: "mrkdwn",
                    text: analysisLine
                }
            });
        }

        blocks.push(
            {
                type: "divider"
            },
            {
                type: "section",
                text: {
                    type: "mrkdwn",
                    text: `*Suggested reply:*\n${displayReply}`
                }
            },
            {
                type: "context",
                elements: [
                    {
                        type: "mrkdwn",
                        text: `💡 Reply in this thread and tag me to submit feedback on this suggestion`
                    }
                ]
            }
        );

        const message = {
            channel: AI_REPLIES_CHANNEL_ID,
            text: `🤖 AI Suggested Reply for conversation ${conversationId}`,
            attachments: [
                {
                    color: '#6C5CE7', // Purple
                    blocks
                }
            ],
            // Store conversationId in metadata for thread reply lookups
            metadata: {
                event_type: 'ai_suggested_reply',
                event_payload: { conversationId }
            }
        };

        const result = await slack.chat.postMessage(message);
        console.log('AI suggested reply sent to Slack:', result.ts);
        return result;
    } catch (error) {
        console.error('Error sending AI suggested reply to Slack:', error.message);
        return {
            success: false,
            error: error.message
        };
    }
}

/**
 * Post the feedback analysis result back to the Slack thread.
 * @param {string} threadTs - The parent message timestamp (thread_ts)
 * @param {object} result - The processFeedback() result
 */
async function sendFeedbackResult(threadTs, result) {
    const ACTION_LABELS = {
        create_article: '📝 Create New Article',
        update_article: '✏️  Update Existing Article',
        update_prompt: '🔧 Update System Prompt',
        skip_query: '🚫 Skip This Query Type',
    };

    const label = ACTION_LABELS[result.action] || result.action;
    const s = result.suggestion;

    let detailLines = [];
    let actionSteps = '';
    switch (result.action) {
        case 'create_article':
            detailLines = [
                `*Title:* ${s.title}`,
                `*Category:* \`${s.category}\``,
                `*Content outline:*\n${s.contentOutline}`,
            ];
            actionSteps = `Create a new article titled "${s.title}" in the \`${s.category}\` category using the outline above.`;
            break;
        case 'update_article':
            detailLines = [
                `*Article to update:* ${s.articleTitle}`,
                `*What's wrong:* ${s.whatIsWrong}`,
                `*Exact changes:*\n\`\`\`${s.suggestedChanges}\`\`\``,
            ];
            actionSteps = `Open the article "${s.articleTitle}" and apply the changes above.`;
            break;
        case 'update_prompt':
            detailLines = [
                `*Issue:* ${s.issue}`,
                `*Rule to add to system prompt:*\n\`\`\`${s.promptRule}\`\`\``,
            ];
            actionSteps = `Add the rule above to the AI reply prompt (replyCustomRules in config).`;
            break;
        case 'skip_query':
            detailLines = [
                `*Query pattern:* ${s.queryPattern}`,
                `*Why:* ${s.reason}`,
            ];
            if (s.promptRule) {
                detailLines.push(`*Rule to add to system prompt:*\n\`\`\`${s.promptRule}\`\`\``);
                actionSteps = `Add the rule above to the AI reply prompt (replyCustomRules in config) so the AI skips these queries.`;
            } else {
                actionSteps = `Add a skip rule for "${s.queryPattern}" to the system prompt.`;
            }
            break;
    }

    const blocks = [
        {
            type: "section",
            text: {
                type: "mrkdwn",
                text: `*${label}* (confidence: ${(result.confidence * 100).toFixed(0)}%)`
            }
        },
        {
            type: "section",
            text: {
                type: "mrkdwn",
                text: `*Reasoning:* ${result.reasoning}`
            }
        },
        { type: "divider" },
        {
            type: "section",
            text: {
                type: "mrkdwn",
                text: detailLines.join('\n\n')
            }
        },
    ];

    if (actionSteps) {
        blocks.push(
            { type: "divider" },
            {
                type: "section",
                text: {
                    type: "mrkdwn",
                    text: `*✅ Next step:* ${actionSteps}`
                }
            }
        );
    }

    const message = {
        channel: AI_REPLIES_CHANNEL_ID,
        thread_ts: threadTs,
        text: `${label} — Feedback Analysis`,
        attachments: [
            {
                color: '#00B894', // Green
                blocks
            }
        ]
    };

    try {
        const res = await slack.chat.postMessage(message);
        console.log('Feedback result posted to Slack thread:', res.ts);
        return res;
    } catch (error) {
        console.error('Error posting feedback result to Slack:', error.message);
        return { success: false, error: error.message };
    }
}

/**
 * Fetch the parent message of a thread to extract the conversationId.
 * Uses metadata if available, otherwise parses the message text.
 * @param {string} channelId - Slack channel ID
 * @param {string} threadTs - Thread parent message timestamp
 * @returns {Promise<string|null>} The Intercom conversation ID or null
 */
async function getConversationIdFromThread(channelId, threadTs) {
    try {
        const result = await slack.conversations.history({
            channel: channelId,
            latest: threadTs,
            inclusive: true,
            limit: 1,
            include_all_metadata: true,
        });

        const parentMessage = result.messages?.[0];
        if (!parentMessage) return null;

        // Try metadata first
        if (parentMessage.metadata?.event_payload?.conversationId) {
            return parentMessage.metadata.event_payload.conversationId;
        }

        // Fallback: parse from message text (looks for "conversations/XXXX|")
        const textMatch = (parentMessage.text || '').match(/conversations\/(\d+)\|/);
        if (textMatch) return textMatch[1];

        // Also check attachments/blocks
        const blocksText = JSON.stringify(parentMessage.attachments || parentMessage.blocks || '');
        const blockMatch = blocksText.match(/conversations\/(\d+)\|/);
        if (blockMatch) return blockMatch[1];

        return null;
    } catch (error) {
        console.error('Error fetching thread parent message:', error.message);
        return null;
    }
}

module.exports = {
    sendSlackNotification,
    testSlackConnection,
    sendDailyAnalytics,
    sendAiSuggestedReply,
    sendFeedbackResult,
    getConversationIdFromThread,
    getBotUserId,
    AI_REPLIES_CHANNEL_ID,
    BUG_REPORTS_CHANNEL_ID,
}; 