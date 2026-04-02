# Intercom AI Support Bot

An AI-powered customer support bot that integrates with Intercom, OpenAI, Slack, and MongoDB. It analyzes incoming conversations, generates intelligent replies using RAG (Retrieval-Augmented Generation) over your help center articles, and routes complex cases to human agents.

## How It Works

1. Customer sends a message in Intercom
2. Webhook fires → bot assigns the conversation to itself
3. **GPT analyzes** the conversation: contact type, sentiment, premium status
4. **RAG search** finds relevant help center articles via embeddings
5. **GPT generates a reply** grounded in those articles (no hallucination)
6. Reply is sent to the customer and posted to Slack for team review
7. If the bot can't help → it hands off to a human agent

### Smart Escalation

- After 2+ bot replies with no resolution, the AI is given an `escalate_to_human` tool
- Frustrated customers or explicit "speak to a human" requests trigger escalation
- Once handed off, the bot never re-engages that conversation

## Quick Start

### Prerequisites

- Node.js 14+
- MongoDB
- OpenAI API key
- Intercom workspace with API access
- Slack workspace with a bot

### Setup

```bash
# 1. Clone the repo
git clone https://github.com/user/intercom-ai-support-bot.git
cd intercom-ai-support-bot

# 2. Install dependencies
npm install

# 3. Configure your product
cp sample.config.js src/config.js    # Edit with your company details
cp sample.env .env                   # Fill in your API keys

# 4. (Optional) Add private knowledge base
cp sample.internal-faq.md src/prompts/internal-faq.md   # Edit with product-specific facts

# 5. Add your support articles
# Option A: Pull from Intercom Help Center
node scripts/sync-articles.js

# Option B: Add markdown files manually to src/support_articles/
# Then generate embeddings:
node scripts/generate-embeddings.js

# 6. Start the server
npm start                         # production
npm run dev                       # development (auto-reload)
pm2 start ecosystem.config.js    # PM2 managed
```

## Configuration

All product-specific configuration lives in **`src/config.js`**. Copy `sample.config.js` to get started.

### Company

```javascript
company: {
    name: 'YourCompany',
    description: 'A brief description for AI context',
}
```

Used in all AI prompts via `{{COMPANY_NAME}}` placeholders.

### Contact Types

Define how the bot classifies and routes conversations:

```javascript
contactTypes: [
    {
        id: 'bug_report',
        label: 'Bug Report',
        emoji: '🐛',
        description: 'App crashes, features not working, display bugs',
        escalationThreshold: 2,    // Enable escalation after 2 bot replies
        skipAiReply: false,        // true = silently hand off (e.g. spam)
        staticReply: null,         // Set a string to send a fixed reply
        notifySlack: true,         // Always notify Slack
        notifySlackWhen: null,     // Or: { sentiment: 'negative' }
        injectArticles: [],        // Article paths to always include in RAG
        extraInstruction: null,    // Extra AI instructions for this type
    },
    // ... add more types for your product
]
```

The AI automatically classifies conversations into these types using the `description` field.

### Custom Prompt Rules

```javascript
prompts: {
    // Rules for how the AI classifies conversations
    analysisCustomRules: [
        'If the user mentions API rate limits, classify as technical_issue',
    ],
    // Rules for how the AI replies
    replyCustomRules: [
        'When users ask about pricing, always mention the free tier.',
        'Never recommend third-party tools.',
    ],
    // Platforms to watch for in conversations
    mentionedPlatforms: ['Slack', 'GitHub', 'Jira'],
}
```

### Models

```javascript
models: {
    analysis: 'gpt-4o',                 // Conversation analysis
    summary: 'gpt-3.5-turbo',           // Short summaries
    reply: 'gpt-4o-mini',               // AI reply generation
    embedding: 'text-embedding-3-small', // Article embeddings
}
```

### Behavior

```javascript
behavior: {
    humanAgentLookbackDays: 7,     // Skip if human replied within this window
    escalationLookbackDays: 2,     // Only count recent bot replies for escalation
    similarityThreshold: 0.4,      // Min cosine similarity for article matching
    defaultEscalationThreshold: 2, // Default bot replies before escalation
    analyticsHour: 10,             // Daily analytics report hour (server time)
}
```

## Support Articles

The bot uses RAG to find relevant articles for each conversation. Articles are markdown files in `src/support_articles/` with pre-computed embeddings in `src/data/article_embeddings.json`.

### From Intercom Help Center

```bash
node scripts/sync-articles.js    # Downloads articles + generates embeddings
```

### Manual Articles

1. Add `.md` files to `src/support_articles/` (organize in subdirectories by category)
2. Run `node scripts/generate-embeddings.js` to compute embeddings

### Internal FAQ

For private knowledge that shouldn't be in published articles, create `src/prompts/internal-faq.md`. This is appended to the AI system prompt at runtime. See `sample.internal-faq.md` for the template.

## Intercom Webhook Setup

The bot receives conversations via Intercom webhooks.

1. Go to **Intercom Developer Hub** → your app → **Webhooks**
2. Set the webhook URL to `https://your-domain/webhooks/intercom`
3. Subscribe to topics: `conversation.user.created`, `conversation.user.replied`
4. Copy the **Client Secret** and set it as `INTERCOM_WEBHOOK_SECRET` in `.env`

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/webhooks/intercom` | Main entry point (Intercom webhooks) |
| POST | `/api/v1/reply` | External API — stateless AI reply for non-Intercom integrations |
| POST | `/slack/events` | Slack feedback from AI review threads |
| GET | `/health` | Health check |

## External API

The bot exposes a stateless API for generating AI replies outside of Intercom (website widgets, WhatsApp, email, internal tools, etc.). No Intercom, Slack, or MongoDB side effects — only calls OpenAI.

### Setup

Set `API_KEY` in your `.env`:

```bash
API_KEY=your-secret-key-here
```

If `API_KEY` is not set, the API returns `503`.

### Request

```bash
curl -X POST http://localhost:3001/api/v1/reply \
  -H "Authorization: Bearer your-secret-key-here" \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [
      {"role": "customer", "text": "I can'\''t sync my Binance account"},
      {"role": "agent", "text": "Have you tried reconnecting?"},
      {"role": "customer", "text": "Yes, still not working"}
    ]
  }'
```

- **`messages`** (required): Array of `{ role, text, timestamp? }`. `role` is `"customer"` or `"agent"`. At least one customer message required. `timestamp` is optional ISO 8601.

### Response

```json
{
  "action": "reply",
  "reply": "Here's how to reconnect your account...",
  "analysis": {
    "contactType": "sync_issue",
    "sentiment": "negative",
    "sentimentScore": -0.5,
    "summary": "User cannot sync Binance after reconnecting",
    "isPremiumUser": false,
    "requiresAttention": false,
    "mentionedPlatforms": ["binance"]
  },
  "articles": [
    { "title": "How to Connect Binance", "url": "https://...", "score": 0.87 }
  ]
}
```

When no articles match, `action` is `"no_match"` with a configurable fallback message (`config.messages.apiNoMatchReply`).

### Key behaviors

- **Always replies** — the escalation tool is disabled; the AI must always produce a text response
- **No hallucination on zero articles** — returns a canned fallback instead of letting the model answer from general knowledge
- **30s timeout** — returns `504` if OpenAI hangs
- **Timing-safe auth** — API key comparison uses `crypto.timingSafeEqual`

## Testing

```bash
# Run all tests
node scripts/test-scenarios.js

# Deterministic tests only (no OpenAI calls — fast & free)
node scripts/test-scenarios.js --deterministic

# AI behavioral tests only (requires OPENAI_API_KEY)
node scripts/test-scenarios.js --ai-only
```

The test suite has three layers:

- **Deterministic tests**: Test routing logic, escalation thresholds, webhook handling — no API calls needed
- **API route tests**: Test auth, validation, message normalization, and response mapping for the external API — no API calls needed
- **AI behavioral tests**: Call `generateAiSuggestedReply` with synthetic conversations — validates the AI behaves correctly

Add your own product-specific AI tests in `scripts/test-scenarios.js`. See the example tests for the pattern.

## Scripts

| Script | Purpose |
|---|---|
| `debug-conversation.js <id>` | Debug dump (Intercom API + MongoDB data) |
| `simulate-conversation.js <id>` | Replay conversation turns through the AI |
| `test-article-suggestion.js <id>` | Re-trigger analysis via the running server |
| `sync-articles.js` | Download Intercom articles + regenerate embeddings |
| `download-articles.js` | Download articles only |
| `generate-embeddings.js` | Regenerate embeddings from local articles |
| `submit-feedback.js` | Submit feedback to MongoDB |

## Feedback Loop

When a team member replies in the Slack AI review thread:

1. The correction is extracted and the conversation is looked up
2. GPT analyzes why the AI reply was wrong
3. Recommends: create article, update article, update prompt rule, or skip
4. Result saved to MongoDB and posted back to the Slack thread

## Environment Variables

See `sample.env` for all required variables:

- `INTERCOM_ACCESS_TOKEN` — Intercom API token
- `INTERCOM_ADMIN_ID` — Bot's admin ID in Intercom
- `INTERCOM_WEBHOOK_SECRET` — Client secret for webhook HMAC verification
- `MONGODB_URI` — MongoDB connection string
- `OPENAI_API_KEY` — OpenAI API key
- `SLACK_BOT_TOKEN` — Slack bot OAuth token
- `SLACK_CHANNEL_ID` — Default Slack channel for notifications
- `PORT` — Server port (default: 3001)
- `API_KEY` — (Optional) API key for external integrations (`POST /api/v1/reply`)

## License

[MIT](LICENSE)

---

Created for [CoinStats](https://coinstats.app) 🧡
