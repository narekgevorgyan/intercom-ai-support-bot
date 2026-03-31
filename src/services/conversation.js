const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const dotenv = require('dotenv');
const config = require('../config');
const { sendSlackNotification, sendDailyAnalytics, BUG_REPORTS_CHANNEL_ID } = require('./slack');
const { MongoClient } = require('mongodb');

// Load environment variables
dotenv.config();

// Validate required environment variables
if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY environment variable is missing');
}

// Initialize OpenAI
const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
});

// ─── Config-driven constants ─────────────────────────────────────────────────

const ANALYSIS_MODEL = config.models.analysis;
const SUMMARY_MODEL = config.models.summary;
const ANALYSIS_PROMPT_FILE = path.join(__dirname, '..', 'prompts', 'analysis-base.txt');

// Build contact type maps from config
const contactTypeMap = new Map(config.contactTypes.map(ct => [ct.id, ct]));
const contactTypeIds = config.contactTypes.map(ct => ct.id);

// ─── Dynamic Prompt Building ─────────────────────────────────────────────────

/**
 * Build the analysis system prompt from the base template + config values.
 * Fills in company name, contact types, platform list, and custom rules.
 */
function buildAnalysisPrompt() {
    const baseTemplate = fs.readFileSync(ANALYSIS_PROMPT_FILE, 'utf-8').trim();

    // Build contact types block
    const contactTypesBlock = config.contactTypes.map(ct =>
        `- "${ct.id}": ${ct.description}`
    ).join('\n');

    // Build "avoid other" rules from contact type descriptions
    const avoidOtherRules = config.contactTypes
        .filter(ct => ct.id !== 'other')
        .map(ct => `- ${ct.description.split(',')[0]} → ${ct.id}`)
        .join('\n');

    // Build platforms list
    const platformsList = config.prompts.mentionedPlatforms.join(', ');

    // Build requiresAttention rules
    const requiresAttentionRules = config.prompts.requiresAttentionRules
        .map(r => `- ${r}`).join('\n');

    // Build doNotRequireAttention rules
    const doNotRequireAttention = config.prompts.doNotRequireAttention
        .map(r => `- ${r}`).join('\n');

    // Build custom rules
    const customRules = config.prompts.analysisCustomRules.length > 0
        ? config.prompts.analysisCustomRules.map(r => `- ${r}`).join('\n')
        : '';

    return baseTemplate
        .replace(/\{\{COMPANY_NAME\}\}/g, config.company.name)
        .replace('{{COMPANY_DESCRIPTION}}', config.company.description)
        .replace('{{CONTACT_TYPES_BLOCK}}', contactTypesBlock)
        .replace('{{MENTIONED_PLATFORMS}}', platformsList)
        .replace('{{AVOID_OTHER_RULES}}', avoidOtherRules)
        .replace('{{REQUIRES_ATTENTION_RULES}}', requiresAttentionRules)
        .replace('{{DO_NOT_REQUIRE_ATTENTION}}', doNotRequireAttention)
        .replace('{{CUSTOM_RULES}}', customRules);
}

// Pre-build the analysis prompt at module load time (it doesn't change at runtime)
const ANALYSIS_SYSTEM_PROMPT = buildAnalysisPrompt();

// Function to filter messages from last 7 days
function filterRecentMessages(messages) {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    return messages.filter(message => {
        const messageDate = new Date(message.created_at * 1000); // Convert Unix timestamp to Date
        return messageDate >= sevenDaysAgo;
    });
}

// Add tracking for last notification time
async function shouldSendSlackNotification(conversationId, db) {
    const lastNotification = await db.collection('slack_notifications').findOne({
        conversationId,
        notified_at: {
            $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) // 24 hours ago
        }
    });

    return !lastNotification;
}

// Track notification in database
async function trackSlackNotification(conversationId, analysis, db) {
    await db.collection('slack_notifications').insertOne({
        conversationId,
        notified_at: new Date(),
        analysis: {
            isPremiumUser: analysis.isPremiumUser,
            planType: analysis.planType,
            sentiment: analysis.sentiment,
            sentimentScore: analysis.sentimentScore,
            summary: analysis.summary,
            mentionedPlatforms: analysis.mentionedPlatforms
        }
    });
}

// ─── Notification Routing (config-driven) ─────────────────────────────────────

/**
 * Evaluate whether a Slack notification should be sent for a given analysis,
 * based on the contact type's config (notifySlack, notifySlackWhen).
 */
function shouldNotifyForContactType(analysis) {
    // requiresAttention always triggers notification
    if (analysis.requiresAttention) return true;

    const ctConfig = contactTypeMap.get(analysis.contactType);
    if (!ctConfig) return false;

    // Always notify for this contact type
    if (ctConfig.notifySlack) return true;

    // Conditional notification
    if (ctConfig.notifySlackWhen) {
        const condition = ctConfig.notifySlackWhen;
        if (condition.sentiment && analysis.sentiment !== condition.sentiment) return false;
        if (condition.maxSentimentScore != null && analysis.sentimentScore > condition.maxSentimentScore) return false;
        return true;
    }

    return false;
}

// Function to analyze conversation for premium users and sentiment
async function analyzeConversation(messages, options = {}) {
    try {
        // Filter messages from last 7 days
        const recentMessages = filterRecentMessages(messages);

        if (recentMessages.length === 0) {
            return {
                isPremiumUser: false,
                planType: "Unknown",
                sentiment: "neutral",
                sentimentScore: 0,
                summary: "No messages in the last 7 days",
                requiresAttention: false,
                analyzed_message_count: 0,
                analysis_timeframe: "last 7 days"
            };
        }

        const messageContent = recentMessages
            .map(msg => `${msg.author.type}: ${msg.text}`)
            .join('\n');

        const analysisResponse = await openai.chat.completions.create({
            model: ANALYSIS_MODEL,
            messages: [
                {
                    role: "system",
                    content: ANALYSIS_SYSTEM_PROMPT
                },
                {
                    role: "user",
                    content: `Analyze this conversation:\n${messageContent}`
                }
            ],
            response_format: {
                type: "json_schema",
                json_schema: {
                    name: "conversation_analysis",
                    strict: true,
                    schema: {
                        type: "object",
                        properties: {
                            isPremiumUser: { type: "boolean", description: "True if user mentions being a premium/paying customer" },
                            planType: { type: "string", enum: ["Premium", "Degen", "Free", "Unknown"], description: "User's subscription plan type" },
                            sentiment: { type: "string", enum: ["negative", "neutral", "positive"], description: "Overall sentiment of the user" },
                            sentimentScore: { type: "number", description: "Sentiment score from -1 (very negative) to 1 (very positive)" },
                            summary: { type: "string", description: "Brief summary of the main issue" },
                            requiresAttention: { type: "boolean", description: "True for product bugs, sync issues, or premium users with app problems" },
                            isWithdrawalQuestion: { type: "boolean", description: "True if user asks about withdrawing funds" },
                            mentionedPlatforms: { type: "array", items: { type: "string" }, description: "List of ALL mentioned platforms/exchanges/wallets/blockchains" },
                            isBillingRelated: { type: "boolean", description: "True if issue is about billing, renewal, or refunds" },
                            contactType: {
                                type: "string",
                                enum: contactTypeIds,
                                description: "Most specific category - avoid 'other' when possible"
                            }
                        },
                        required: ["isPremiumUser", "planType", "sentiment", "sentimentScore", "summary", "requiresAttention", "isWithdrawalQuestion", "mentionedPlatforms", "isBillingRelated", "contactType"],
                        additionalProperties: false
                    }
                }
            },
            max_completion_tokens: 1000
        });

        const analysis = JSON.parse(analysisResponse.choices[0].message.content);

        // Force requiresAttention to false for configured types
        if (config.prompts.forceNoAttention.includes(analysis.contactType)) {
            analysis.requiresAttention = false;
        }

        // Add metadata about the analysis
        const enrichedAnalysis = {
            ...analysis,
            analyzed_message_count: recentMessages.length,
            analysis_timeframe: "last 7 days"
        };

        // Determine if we should send Slack notification (config-driven)
        const shouldSendToSlack = !options.skipNotifications && shouldNotifyForContactType(analysis);

        if (shouldSendToSlack) {
            try {
                const shouldNotify = await shouldSendSlackNotification(messages[0]?.conversationId, db);

                if (shouldNotify) {
                    // Determine notification type using config emoji + label
                    const ctConfig = contactTypeMap.get(analysis.contactType);
                    let notificationType = '🚨 Attention Required';
                    if (ctConfig) {
                        notificationType = `${ctConfig.emoji} ${ctConfig.label}`;
                    }

                    // Add contact type to Slack notification if it's relevant
                    const additionalInfo = [
                        `${analysis.sentiment} (${analysis.sentimentScore})`,
                        analysis.mentionedPlatforms?.length ? `Platforms: ${analysis.mentionedPlatforms.join(', ')}` : '',
                        analysis.contactType ? `Type: ${analysis.contactType}` : '',
                        analysis.isPremiumUser ? `Plan: ${analysis.planType}` : ''
                    ].filter(Boolean).join(' | ');

                    // Route bug reports to the dedicated bug channel if configured
                    const bugChannel = (analysis.contactType === 'product_bug' && BUG_REPORTS_CHANNEL_ID)
                        ? BUG_REPORTS_CHANNEL_ID
                        : null;

                    await sendSlackNotification(
                        messages[0]?.conversationId,
                        analysis.summary,
                        notificationType,
                        additionalInfo,
                        bugChannel
                    );

                    // Track the notification
                    await trackSlackNotification(messages[0]?.conversationId, analysis, db);

                    // Add notification status to analysis
                    enrichedAnalysis.notification_sent = true;
                    enrichedAnalysis.notification_type = notificationType;
                } else {
                    enrichedAnalysis.notification_sent = false;
                    enrichedAnalysis.notification_skipped_reason = 'Recently notified';
                }
            } catch (slackError) {
                console.error('Failed to send Slack notification:', slackError);
                enrichedAnalysis.notification_sent = false;
                enrichedAnalysis.notification_error = slackError.message;
            }
        }

        return enrichedAnalysis;
    } catch (error) {
        console.error('Error analyzing conversation:', error);
        return {
            isPremiumUser: false,
            planType: "Unknown",
            sentiment: "neutral",
            sentimentScore: 0,
            summary: "Failed to analyze conversation",
            requiresAttention: false,
            analyzed_message_count: 0,
            analysis_timeframe: "last 7 days",
            error: error.message
        };
    }
}

/**
 * Convert an HTML string (from Intercom message body) to plain text.
 * Also extracts image URLs from <img> tags.
 * @param {string} html - The HTML body
 * @returns {{ text: string, imageUrls: string[] }}
 */
function parseHtmlBody(html) {
    if (!html) return { text: '', imageUrls: [] };

    // Extract image URLs from <img> tags
    const imageUrls = [];
    const imgRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
    let match;
    while ((match = imgRegex.exec(html)) !== null) {
        // Decode HTML entities in the URL
        const url = match[1]
            .replace(/&amp;/g, '&')
            .replace(/&#39;/g, "'")
            .replace(/&quot;/g, '"');
        // Only include Intercom CDN images (customer uploads), skip UI/icon images
        if (url.includes('downloads.intercomcdn.com')) {
            imageUrls.push(url);
        }
    }

    // Convert HTML to plain text
    let text = html
        .replace(/<img[^>]*>/gi, '')            // Remove image tags (already extracted)
        .replace(/<br\s*\/?>/gi, '\n')          // <br> → newline
        .replace(/<\/p>/gi, '\n')               // </p> → newline
        .replace(/<\/li>/gi, '\n')              // </li> → newline
        .replace(/<li[^>]*>/gi, '- ')           // <li> → bullet
        .replace(/<\/div>/gi, '\n')             // </div> → newline
        .replace(/<[^>]+>/g, '')                // Strip remaining HTML tags
        .replace(/&amp;/g, '&')                 // Decode common entities
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\n{3,}/g, '\n\n')            // Collapse multiple newlines
        .trim();

    return { text, imageUrls };
}

// Function to extract messages from conversation (handles HTML bodies)
function extractMessages(conversation) {
    const messages = [];

    // Add initial message if it exists
    if (conversation.source && conversation.source.body) {
        const { text, imageUrls } = parseHtmlBody(conversation.source.body);
        messages.push({
            author: {
                type: conversation.source.author?.type || 'user',
                id: conversation.source.author?.id,
                name: conversation.source.author?.name,
                email: conversation.source.author?.email
            },
            text,
            imageUrls,
            created_at: conversation.created_at,
            url: conversation.source.url,
            delivered_as: conversation.source.delivered_as
        });
    }

    // Add conversation parts
    if (conversation.conversation_parts && conversation.conversation_parts.conversation_parts) {
        conversation.conversation_parts.conversation_parts.forEach(part => {
            if (part.body) {
                const { text, imageUrls } = parseHtmlBody(part.body);
                messages.push({
                    author: {
                        type: part.author?.type,
                        id: part.author?.id,
                        name: part.author?.name,
                        email: part.author?.email
                    },
                    text,
                    imageUrls,
                    created_at: part.created_at,
                    part_type: part.part_type,
                    attachments: part.attachments,
                    metadata: part.metadata
                });
            }
        });
    }

    return messages;
}

// Function to generate conversation summaries
async function generateSummaries(messages) {
    try {
        // Filter messages from last 7 days
        const recentMessages = filterRecentMessages(messages);

        if (recentMessages.length === 0) {
            return {
                short_summary: "No messages in the last 7 days",
                analyzed_message_count: 0,
                analysis_timeframe: "last 7 days"
            };
        }

        const messageContent = recentMessages
            .map(msg => `${msg.author.type}: ${msg.text}`)
            .join('\n');

        // Generate short summary
        const shortSummaryResponse = await openai.chat.completions.create({
            model: SUMMARY_MODEL,
            messages: [
                {
                    role: "system",
                    content: "You are a helpful assistant that summarizes customer service conversations. Provide a brief, one-sentence summary of the main customer request or issue."
                },
                {
                    role: "user",
                    content: `Please summarize this conversation in one sentence:\n${messageContent}`
                }
            ],
            max_tokens: 100
        });

        return {
            short_summary: shortSummaryResponse.choices[0].message.content.trim(),
            analyzed_message_count: recentMessages.length,
            analysis_timeframe: "last 7 days"
        };
    } catch (error) {
        console.error('Error generating summaries:', error);
        return {
            short_summary: "Failed to generate summary",
            error: error.message
        };
    }
}

// Update the database initialization
async function connectToDatabase() {
    try {
        const client = new MongoClient(uri);
        await client.connect();
        logger.info('Connected to MongoDB');
        db = client.db(config.database.name);

        // Create index for slack notifications
        await db.collection('slack_notifications').createIndex(
            { conversationId: 1, notified_at: 1 },
            { background: true }
        );

        return db;
    } catch (error) {
        logger.error('MongoDB connection error:', error);
        throw error;
    }
}

let db;

function setDb(database) {
    db = database;
}

// Add after other functions, before module.exports
async function generateDailyAnalytics(db) {
    try {
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

        // Get conversations from the last 24 hours
        const conversations = await db.collection('conversations')
            .find({
                'analysis.generated_at': { $gte: oneDayAgo }
            })
            .toArray();

        // Initialize counters from config contact types
        const contact_types = {};
        for (const ct of config.contactTypes) {
            contact_types[ct.id] = 0;
        }

        const analytics = {
            total_conversations: conversations.length,
            contact_types,
            premium_users: 0,
            sentiment: {
                positive: 0,
                neutral: 0,
                negative: 0
            },
            platforms_mentioned: {},
            slack_notifications_sent: 0,
            ai_replies: {
                with_suggestion: 0,
                without_suggestion: 0
            },
            conversations_without_ai_reply: []
        };

        // Process each conversation
        conversations.forEach(conversation => {
            const analysis = conversation.analysis;
            if (!analysis) return;

            // Count contact types (handle both old and new types)
            if (analysis.contactType) {
                if (analytics.contact_types.hasOwnProperty(analysis.contactType)) {
                    analytics.contact_types[analysis.contactType]++;
                } else {
                    analytics.contact_types.other++;
                }
            }

            // Count premium users
            if (analysis.isPremiumUser) {
                analytics.premium_users++;
            }

            // Count sentiment
            if (analysis.sentiment) {
                analytics.sentiment[analysis.sentiment]++;
            }

            // Count mentioned platforms
            if (analysis.mentionedPlatforms) {
                analysis.mentionedPlatforms.forEach(platform => {
                    // Normalize platform names
                    const normalizedPlatform = platform.trim();
                    if (normalizedPlatform && normalizedPlatform.toLowerCase() !== config.company.name.toLowerCase()) {
                        analytics.platforms_mentioned[normalizedPlatform] = (analytics.platforms_mentioned[normalizedPlatform] || 0) + 1;
                    }
                });
            }

            // Count Slack notifications
            if (analysis.notification_sent) {
                analytics.slack_notifications_sent++;
            }

            // Count AI suggested replies
            if (conversation.aiSuggestedReply && conversation.aiSuggestedReply.suggestedReply) {
                analytics.ai_replies.with_suggestion++;
            } else {
                analytics.ai_replies.without_suggestion++;
                // Track conversations without AI reply (keep up to 5 samples)
                if (analytics.conversations_without_ai_reply.length < 5) {
                    analytics.conversations_without_ai_reply.push({
                        id: conversation.id,
                        summary: analysis.summary || 'No summary'
                    });
                }
            }
        });

        // Calculate percentages
        const percentages = {
            contact_types: {},
            premium_percentage: (analytics.premium_users / analytics.total_conversations * 100).toFixed(1),
            sentiment: {},
            platforms: {},
            ai_reply_coverage: analytics.total_conversations > 0
                ? (analytics.ai_replies.with_suggestion / analytics.total_conversations * 100).toFixed(1)
                : '0.0'
        };

        // Calculate contact type percentages
        Object.entries(analytics.contact_types).forEach(([type, count]) => {
            percentages.contact_types[type] = (count / analytics.total_conversations * 100).toFixed(1);
        });

        // Calculate sentiment percentages
        Object.entries(analytics.sentiment).forEach(([type, count]) => {
            percentages.sentiment[type] = (count / analytics.total_conversations * 100).toFixed(1);
        });

        // Calculate platform mention percentages
        Object.entries(analytics.platforms_mentioned).forEach(([platform, count]) => {
            percentages.platforms[platform] = (count / analytics.total_conversations * 100).toFixed(1);
        });

        return {
            raw: analytics,
            percentages,
            conversations,
            period: {
                start: oneDayAgo,
                end: new Date()
            }
        };
    } catch (error) {
        console.error('Error generating daily analytics:', error);
        throw error;
    }
}

// Add this function to schedule daily analytics
async function runDailyAnalytics(db) {
    try {
        const analytics = await generateDailyAnalytics(db);

        // Format message for Slack
        const message = formatDailyAnalytics(analytics);

        // Send to Slack
        await sendDailyAnalytics(message);

        console.log('Daily analytics sent successfully');
    } catch (error) {
        console.error('Error running daily analytics:', error);
    }
}

// Helper function to format analytics for Slack
function formatDailyAnalytics(analytics) {
    const { percentages, raw, conversations } = analytics;
    const intercomAppId = config.intercom.appId;

    // Build emoji map from config contact types
    const emojiMap = {};
    for (const ct of config.contactTypes) {
        emojiMap[ct.id] = ct.emoji;
    }

    // Sort contact types by count and get sample conversations (only show types with > 0)
    const sortedContactTypes = Object.entries(raw.contact_types)
        .filter(([, count]) => count > 0)
        .sort(([, countA], [, countB]) => countB - countA)
        .map(([type, count]) => {
            // Get up to 3 sample conversations for this type
            const samples = conversations
                .filter(conv => conv.analysis?.contactType === type)
                .slice(0, 3)
                .map((conv, index) =>
                    `<https://app.intercom.com/a/apps/${intercomAppId}/conversations/${conv.id}|${index + 1}>`
                );

            return {
                type,
                count,
                percentage: percentages.contact_types[type],
                samples,
                emoji: emojiMap[type] || '•',
            };
        });

    // Sort sentiment by count
    const sortedSentiment = Object.entries(raw.sentiment)
        .sort(([, countA], [, countB]) => countB - countA)
        .map(([type, count]) => ({
            type,
            count,
            percentage: percentages.sentiment[type]
        }));

    // Sort platforms by count (only show if there are any)
    const sortedPlatforms = Object.entries(raw.platforms_mentioned)
        .sort(([, countA], [, countB]) => countB - countA)
        .map(([platform, count]) => ({
            platform,
            count,
            percentage: percentages.platforms[platform]
        }));

    // Build summary sections
    const summaryParts = [
        `*📊 Daily Summary*`,
        `Total Conversations: *${raw.total_conversations}*`,
        `Premium Users: *${percentages.premium_percentage}%*`,
        `Slack Alerts Sent: *${raw.slack_notifications_sent || 0}*`,
        '',
        '*Contact Types:*',
        ...sortedContactTypes
            .map(({ type, count, percentage, samples, emoji }) =>
                `${emoji} ${type}: ${percentage}% (${count}) ${samples.length ? `- ${samples.join(', ')}` : ''}`),
        '',
        '*Sentiment:*',
        ...sortedSentiment
            .map(({ type, count, percentage }) => {
                const sentimentEmoji = type === 'negative' ? '😠' : type === 'positive' ? '😊' : '😐';
                return `${sentimentEmoji} ${type}: ${percentage}% (${count})`;
            })
    ];

    // Only add platforms section if there are any
    if (sortedPlatforms.length > 0) {
        summaryParts.push('', '*Platforms Mentioned:*');
        summaryParts.push(...sortedPlatforms
            .map(({ platform, count, percentage }) =>
                `• ${platform}: ${percentage}% (${count} mentions)`));
    }

    // AI Suggested Replies section
    summaryParts.push('', '*🤖 AI Suggested Replies:*');
    summaryParts.push(`✅ Matched: ${percentages.ai_reply_coverage}% (${raw.ai_replies.with_suggestion})`);
    const noMatchPercentage = raw.total_conversations > 0
        ? (raw.ai_replies.without_suggestion / raw.total_conversations * 100).toFixed(1)
        : '0.0';
    summaryParts.push(`❌ No match: ${noMatchPercentage}% (${raw.ai_replies.without_suggestion})`);

    // Show sample conversations where AI couldn't suggest a reply
    if (raw.conversations_without_ai_reply && raw.conversations_without_ai_reply.length > 0) {
        summaryParts.push('', '*Conversations without AI suggestion:*');
        raw.conversations_without_ai_reply.forEach((conv, index) => {
            summaryParts.push(`${index + 1}. <https://app.intercom.com/a/apps/${intercomAppId}/conversations/${conv.id}|${conv.summary}>`);
        });
    }

    return {
        total_conversations: raw.total_conversations,
        summary: summaryParts.join('\n')
    };
}

module.exports = {
    extractMessages,
    parseHtmlBody,
    generateSummaries,
    analyzeConversation,
    filterRecentMessages,
    setDb,
    generateDailyAnalytics,
    runDailyAnalytics
};
