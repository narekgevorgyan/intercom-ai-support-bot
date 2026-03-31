/**
 * Sample Bot Configuration — Copy this to src/config.js and customize for your product.
 *
 * This file is the single source of truth for all business-logic configuration.
 * Secrets (API tokens, keys) stay in .env — this file holds product-specific values only.
 *
 * Steps to configure:
 *   1. Copy this file to src/config.js
 *   2. Fill in your company details, Intercom app ID, Slack channel IDs
 *   3. Customize contact types for your support categories
 *   4. Add custom prompt rules for your product domain
 *   5. Set up .env with your API keys (see sample.env)
 */

module.exports = {
    // ─── Company ──────────────────────────────────────────────────────────────
    // Used in AI prompts to give the bot product context.
    company: {
        name: 'YourCompany',
        description: 'A brief description of your product for AI context. '
            + 'Example: "a SaaS platform that helps teams collaborate on documents"',
    },

    // ─── Intercom ─────────────────────────────────────────────────────────────
    intercom: {
        appId: 'your-intercom-app-id', // Found in Intercom Settings → Workspace → General
        // Used to build deep links in Slack messages: https://app.intercom.com/a/apps/{appId}/conversations/{id}
    },

    // ─── Database ─────────────────────────────────────────────────────────────
    database: {
        name: 'support-bot-db', // MongoDB database name
    },

    // ─── Slack Channels ───────────────────────────────────────────────────────
    slack: {
        aiRepliesChannelId: '',  // Channel where AI replies are posted for team review
        bugReportsChannelId: null, // Optional: dedicated channel for bug reports (null = use default)
    },

    // ─── AI Models ────────────────────────────────────────────────────────────
    // Change these to use different OpenAI models (or compatible API endpoints).
    models: {
        analysis: 'gpt-4o',                 // Conversation analysis (contact type, sentiment)
        summary: 'gpt-3.5-turbo',           // Short summary generation
        reply: 'gpt-4o-mini',               // AI reply generation
        embedding: 'text-embedding-3-small', // Article embedding for RAG search
    },

    // ─── Contact Types ────────────────────────────────────────────────────────
    // Each type defines how the bot handles conversations of that category.
    // The AI will classify incoming conversations into one of these types.
    //
    // Fields:
    //   id                  – Unique identifier (used in code and MongoDB)
    //   label               – Human-readable label (shown in Slack)
    //   emoji               – Emoji for Slack notifications
    //   description         – Helps the AI classify conversations (be specific!)
    //   escalationThreshold – Number of bot replies before escalation tool is enabled
    //   skipAiReply         – If true, bot unassigns immediately (no AI reply)
    //   staticReply         – If set, bot sends this exact text instead of AI reply
    //   notifySlack         – If true, always sends a Slack notification
    //   notifySlackWhen     – Conditional notification (e.g. { sentiment: 'negative' })
    //   injectArticles      – Article file paths to always include in RAG context
    //   extraInstruction    – Extra instructions appended to the AI prompt for this type
    contactTypes: [
        {
            id: 'general_inquiry',
            label: 'General Inquiry',
            emoji: '❓',
            description: 'General questions about the product, how-to questions',
            escalationThreshold: 2,
            skipAiReply: false,
            staticReply: null,
            notifySlack: false,
            notifySlackWhen: null,
            injectArticles: [],
            extraInstruction: null,
        },
        {
            id: 'bug_report',
            label: 'Bug Report',
            emoji: '🐛',
            description: 'App crashes, features not working, incorrect behavior, display bugs',
            escalationThreshold: 2,
            skipAiReply: false,
            staticReply: null,
            notifySlack: true,
            notifySlackWhen: null,
            injectArticles: [],
            extraInstruction: `**IMPORTANT FOR BUG REPORTS:**
- Acknowledge the issue and tell the customer the team is looking into it.
- If the report is vague, ask 2-3 focused follow-up questions.
- For clear and specific bug reports, do NOT ask for more details.`,
        },
        {
            id: 'billing',
            label: 'Billing',
            emoji: '💳',
            description: 'Subscription, payment issues, charged but no access',
            escalationThreshold: 2,
            skipAiReply: false,
            staticReply: null,
            notifySlack: false,
            notifySlackWhen: null,
            injectArticles: [],
            extraInstruction: null,
        },
        {
            id: 'feedback',
            label: 'Feedback',
            emoji: '💡',
            description: 'Feature requests, suggestions, complaints about features',
            escalationThreshold: 2,
            skipAiReply: false,
            staticReply: null,
            notifySlack: true,
            notifySlackWhen: null,
            injectArticles: [],
            extraInstruction: null,
        },
        {
            id: 'other',
            label: 'Other',
            emoji: '📋',
            description: "ONLY use if message is incomplete, just a greeting, or truly doesn't fit any category",
            escalationThreshold: 2,
            skipAiReply: false,
            staticReply: null,
            notifySlack: false,
            notifySlackWhen: null,
            injectArticles: [],
            extraInstruction: null,
        },
    ],

    // ─── Messages ─────────────────────────────────────────────────────────────
    messages: {
        // Random placeholder messages shown while the AI processes a reply.
        typingPlaceholders: [
            "Looking into this for you — one moment! ⏳",
            "Let me pull up the details on this 🔍",
            "Good question — give me a sec to find the best answer 💡",
            "On it! Just checking a few things for you ⚙️",
            "Hang tight — digging into this now 🙌",
        ],
        // Message sent when the AI can't generate a confident reply.
        handoffMessage: "I wasn't able to find a confident answer for this one. I'm passing this to a teammate who can help — they'll be with you shortly! 🙌",
        // Message returned by the external API when no articles match the query.
        apiNoMatchReply: "I wasn't able to find a specific answer to your question. Let me connect you with a team member who can help.",
        // Max placeholder messages per conversation per day (prevents spam).
        maxPlaceholdersPerDay: 2,
    },

    // ─── Behavior ─────────────────────────────────────────────────────────────
    behavior: {
        humanAgentLookbackDays: 7,    // Skip bot reply if human agent replied within this window
        escalationLookbackDays: 2,    // Only count bot replies within this window for escalation
        similarityThreshold: 0.4,     // Minimum cosine similarity for article matching (0.0–1.0)
        defaultEscalationThreshold: 2, // Fallback if contactType has no threshold
        analyticsHour: 10,            // Hour (server time) to send daily analytics (0–23)
    },

    // ─── Prompts (custom rules appended to base templates) ────────────────────
    prompts: {
        // Custom rules appended to the analysis prompt (contact classification).
        // These help the AI correctly classify edge cases for your product.
        analysisCustomRules: [
            // Example: 'If the user mentions API rate limits, classify as technical_issue',
        ],

        // Custom rules appended to the AI reply prompt.
        // These guide how the AI should respond for your specific product.
        replyCustomRules: [
            // Example: 'When users ask about pricing, always link to the pricing page.',
            // Example: 'Never recommend third-party tools — only suggest our built-in features.',
        ],

        // Platforms/services to watch for in analysis (populates mentionedPlatforms field).
        mentionedPlatforms: [
            // Example: 'Slack', 'GitHub', 'Jira', 'Notion',
        ],

        // When should requiresAttention be true? (triggers Slack notification)
        requiresAttentionRules: [
            'User reports a product bug with negative sentiment',
            'User appears to be a team, institutional client, or company',
        ],

        // When requiresAttention should NOT be set
        doNotRequireAttention: [
            'Pure billing/refund disputes',
        ],

        // Contact types where requiresAttention is forced to false
        forceNoAttention: [],
    },
};
