const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const dotenv = require('dotenv');
const config = require('../config');

dotenv.config();

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const EMBEDDINGS_FILE = path.join(__dirname, '..', 'data', 'article_embeddings.json');
const ARTICLES_DIR = path.join(__dirname, '..', 'support_articles');
const REPLY_PROMPT_FILE = path.join(__dirname, '..', 'prompts', 'reply-base.txt');
const INTERNAL_FAQ_FILE = path.join(__dirname, '..', 'prompts', 'internal-faq.md');

// ─── Config-driven constants ─────────────────────────────────────────────────

const EMBEDDING_MODEL = config.models.embedding;
const REPLY_MODEL = config.models.reply;
const SIMILARITY_THRESHOLD = config.behavior.similarityThreshold;

// Build lookup maps from config.contactTypes
const contactTypeMap = new Map(config.contactTypes.map(ct => [ct.id, ct]));

/**
 * Extract a short description snippet from article markdown content.
 * Skips the title line and metadata, returns the first meaningful paragraph truncated.
 * @param {string} content - Full markdown content
 * @param {number} maxLen - Maximum character length (default 120)
 * @returns {string}
 */
function extractArticleDescription(content, maxLen = 120) {
    const lines = content.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        // Skip empty lines, headings, metadata lines (bold links, etc.)
        if (!trimmed) continue;
        if (trimmed.startsWith('#')) continue;
        if (trimmed.startsWith('**Original article:**')) continue;
        if (trimmed.startsWith('---')) continue;
        if (trimmed.startsWith('![')) continue; // images
        // Found a content line
        const clean = trimmed.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, '');
        if (clean.length < 15) continue; // skip very short lines
        return clean.length > maxLen ? clean.substring(0, maxLen) + '...' : clean;
    }
    return '';
}

/**
 * Build the AI reply system prompt from the base template + config custom rules.
 * Replaces {{COMPANY_NAME}} and {{CUSTOM_RULES}} placeholders.
 * Appends the internal FAQ knowledge base if it exists.
 */
function getSystemPrompt() {
    const baseTemplate = fs.readFileSync(REPLY_PROMPT_FILE, 'utf-8').trim();

    // Build custom rules block from config
    const customRules = config.prompts.replyCustomRules;
    const customRulesBlock = customRules.length > 0
        ? '\n' + customRules.map(rule => `- ${rule}`).join('\n')
        : '';

    let prompt = baseTemplate
        .replace(/\{\{COMPANY_NAME\}\}/g, config.company.name)
        .replace('{{CUSTOM_RULES}}', customRulesBlock);

    // Append internal FAQ knowledge base (private, not published to Intercom)
    try {
        if (fs.existsSync(INTERNAL_FAQ_FILE)) {
            const faq = fs.readFileSync(INTERNAL_FAQ_FILE, 'utf-8').trim();
            prompt += '\n\n---\n\n' + faq;
        }
    } catch (err) {
        console.warn('⚠️  Could not read internal FAQ file:', err.message);
    }

    return prompt;
}

// In-memory store for article embeddings
let articleEmbeddings = [];

// ─── Initialization ─────────────────────────────────────────────────────────

/**
 * Load article embeddings from JSON file into memory.
 * Call this once at server startup.
 */
function init() {
    try {
        if (!fs.existsSync(EMBEDDINGS_FILE)) {
            console.error('⚠️  Article embeddings file not found. Run: node scripts/generate-embeddings.js');
            return;
        }

        const raw = fs.readFileSync(EMBEDDINGS_FILE, 'utf-8');
        articleEmbeddings = JSON.parse(raw);
        console.log(`📚  Loaded ${articleEmbeddings.length} article embeddings into memory`);
    } catch (error) {
        console.error('❌  Failed to load article embeddings:', error.message);
    }
}

// ─── Vector Math ────────────────────────────────────────────────────────────

/** Cosine similarity between two vectors */
function cosineSimilarity(a, b) {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ─── Search ─────────────────────────────────────────────────────────────────

/**
 * Find the most relevant articles for a given query.
 * @param {string} query - The user's question or issue
 * @param {number} topN - Number of top results to return (default 3)
 * @returns {Promise<Array<{title, url, category, filePath, score}>>}
 */
async function findRelevantArticles(query, topN = 3) {
    if (articleEmbeddings.length === 0) {
        console.warn('⚠️  No article embeddings loaded. Call init() first.');
        return [];
    }

    // Embed the query
    const response = await openai.embeddings.create({
        model: EMBEDDING_MODEL,
        input: query,
    });
    const queryEmbedding = response.data[0].embedding;

    // Compute similarity against all articles
    const scored = articleEmbeddings.map((article) => ({
        title: article.title,
        url: article.url,
        category: article.category,
        filePath: article.filePath,
        score: cosineSimilarity(queryEmbedding, article.embedding),
    }));

    // Sort by score descending and return top N
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topN);
}

// ─── RAG: Generate AI Suggested Reply ────────────────────────────────────────

/**
 * Filter messages to only include those from the last 30 days.
 */
function filterLastMonth(messages) {
    const oneMonthAgo = new Date();
    oneMonthAgo.setDate(oneMonthAgo.getDate() - 30);
    const cutoff = oneMonthAgo.getTime() / 1000; // Unix timestamp in seconds

    return messages.filter(msg => {
        const ts = msg.created_at;
        if (!ts) return true; // keep messages without timestamps
        return ts >= cutoff;
    });
}

/**
 * Format conversation messages into a readable history string for GPT.
 * Inserts a clear separator before new (unanswered) customer messages
 * that came after the last admin/bot reply so the AI knows what to focus on.
 */
/**
 * Format conversation messages into a readable history string for GPT.
 * Inserts a clear separator before new (unanswered) customer messages.
 * Also collects image URLs from customer messages for GPT vision.
 * @returns {{ text: string, imageUrls: string[] }}
 */
function formatConversationHistory(messages) {
    // Find the index of the last admin/bot message
    let lastAdminIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        const type = messages[i].author?.type;
        if (type === 'admin' || type === 'bot') {
            lastAdminIdx = i;
            break;
        }
    }

    const lines = [];
    const allImageUrls = [];
    let separatorInserted = false;

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const isCustomer = msg.author?.type === 'user' || msg.author?.type === 'lead';
        const role = isCustomer
            ? 'Customer'
            : msg.author?.type === 'admin' ? 'Support Agent' : 'Bot';

        // Insert separator before the first new customer message after last admin reply
        if (!separatorInserted && i > lastAdminIdx && lastAdminIdx !== -1 && isCustomer) {
            lines.push('\n--- NEW UNANSWERED MESSAGES (reply to these) ---\n');
            separatorInserted = true;
        }

        let text = msg.text || '';

        // Collect image URLs from customer messages for GPT vision
        const msgImages = msg.imageUrls || [];
        if (isCustomer && msgImages.length > 0) {
            allImageUrls.push(...msgImages);
            const label = msgImages.length === 1
                ? '[Customer attached an image/screenshot — visible below]'
                : `[Customer attached ${msgImages.length} images/screenshots — visible below]`;
            text = text ? `${label}\n${text}` : label;
        }

        lines.push(`[${role}]: ${text}`);
    }

    return { text: lines.join('\n'), imageUrls: allImageUrls };
}

/**
 * Find matching articles, read their full content, and use GPT to
 * draft a helpful reply based on multiple articles and full conversation history.
 *
 * Article injection is driven by config.contactTypes[].injectArticles — any
 * articles listed there are always included in the context for that contact type.
 *
 * @param {string} conversationId - Intercom conversation ID (for logging)
 * @param {string} userQuestion - The latest user question (used for article search)
 * @param {Array} conversationMessages - Full array of extracted messages from the conversation
 * @param {string} [contactType] - The classified contact type
 * @param {number} [priorBotReplies] - Number of prior bot replies (for escalation gating)
 * @returns {Promise<{suggestedReply: string, matchedArticles: Array, primaryArticleTitle: string, primaryArticleUrl: string, similarityScore: number} | null>}
 */
async function generateAiSuggestedReply(conversationId, userQuestion, conversationMessages = [], contactType = null, priorBotReplies = 0, options = {}) {
    try {
        if (!userQuestion || userQuestion.trim().length === 0) {
            return null;
        }

        // 1. Find the top matching articles
        const topArticles = await findRelevantArticles(userQuestion, 5);

        // Filter to only articles above the similarity threshold
        const relevantArticles = topArticles.filter(a => a.score >= SIMILARITY_THRESHOLD);

        if (relevantArticles.length === 0) {
            console.log(`📖  No article match above threshold for conversation ${conversationId} (best score: ${topArticles[0]?.score?.toFixed(3) || 'N/A'})`);
        } else {
            console.log(`📖  Found ${relevantArticles.length} article(s) above threshold for conversation ${conversationId}:`);
            relevantArticles.forEach((a, i) => console.log(`   ${i + 1}. "${a.title}" (score: ${a.score.toFixed(3)})`));
        }

        // 2. Read the full markdown content of all relevant articles
        const articlesWithContent = [];
        for (const article of relevantArticles) {
            const articlePath = path.join(ARTICLES_DIR, article.filePath);
            try {
                const content = fs.readFileSync(articlePath, 'utf-8');
                articlesWithContent.push({
                    title: article.title,
                    url: article.url,
                    score: article.score,
                    content,
                });
            } catch (readErr) {
                console.warn(`⚠️  Could not read article file ${articlePath}: ${readErr.message}`);
            }
        }

        // 2b. Inject articles from config.contactTypes[].injectArticles
        const ctConfig = contactType ? contactTypeMap.get(contactType) : null;
        if (ctConfig?.injectArticles?.length > 0) {
            for (const articleFilePath of ctConfig.injectArticles) {
                const alreadyIncluded = articlesWithContent.some(a => {
                    // Check by file path match
                    const embEntry = articleEmbeddings.find(e => e.filePath === articleFilePath);
                    return embEntry && a.title === embEntry.title;
                });
                if (!alreadyIncluded) {
                    const fullPath = path.join(ARTICLES_DIR, articleFilePath);
                    try {
                        const content = fs.readFileSync(fullPath, 'utf-8');
                        const embeddingEntry = articleEmbeddings.find(a => a.filePath === articleFilePath);
                        articlesWithContent.push({
                            title: embeddingEntry?.title || path.basename(articleFilePath, '.md'),
                            url: embeddingEntry?.url || '',
                            score: 0, // injected, not from embedding search
                            content,
                            injected: true,
                        });
                        console.log(`📖  Injected article: "${embeddingEntry?.title || articleFilePath}" for ${contactType}`);
                    } catch (readErr) {
                        console.warn(`⚠️  Could not read injected article ${fullPath}: ${readErr.message}`);
                    }
                }
            }
        }

        if (articlesWithContent.length === 0) {
            console.log(`📖  No articles available (similarity + injected) for conversation ${conversationId}`);
            return null;
        }

        // 3. Build the articles context block for GPT
        const articlesContext = articlesWithContent.map((a, i) => {
            const label = a.injected ? '(reference — always included for this query type)' : `Relevance score: ${a.score.toFixed(3)}`;
            return `### Article ${i + 1}: ${a.title}\n**URL:** ${a.url}\n**${label}**\n\n${a.content}`;
        }).join('\n\n---\n\n');

        // 4. Build conversation history (last 30 days) + extract customer image URLs
        const recentMessages = filterLastMonth(conversationMessages);
        const { text: conversationHistory, imageUrls: customerImageUrls } = formatConversationHistory(recentMessages);

        // 5. Call GPT to draft a reply using multiple articles + conversation history as context
        // Add context-specific instructions based on contact type config
        let extraInstruction = '';
        if (ctConfig?.extraInstruction) {
            // Replace {{COMPANY_NAME}} in extraInstruction
            const instruction = ctConfig.extraInstruction.replace(/\{\{COMPANY_NAME\}\}/g, config.company.name);
            extraInstruction = `\n\n---\n\n${instruction}`;
        }

        // Use the prior bot reply count passed from server.js (tracked in MongoDB).
        const botReplyCount = priorBotReplies;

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
                            description: 'Brief reason for why this conversation should be escalated to a human',
                        },
                    },
                    required: ['reason'],
                },
            },
        };

        // Escalation threshold from config (per-contact-type or default)
        const escalationThreshold = ctConfig?.escalationThreshold
            || config.behavior.defaultEscalationThreshold;

        // Build the user message content — use multi-part format if customer attached images
        const userTextContent = `## Support Articles (${articlesWithContent.length} matched)\n\n${articlesContext}\n\n---\n\n## Conversation History\n\n${conversationHistory}\n\n---\n\n## Topic Summary\n\n${userQuestion}${extraInstruction}`;

        let userMessageContent;
        if (customerImageUrls.length > 0) {
            // Multi-part content: text + image URLs for GPT vision
            // Limit to last 4 images to control costs and token usage
            const imagesToSend = customerImageUrls.slice(-4);
            userMessageContent = [
                { type: 'text', text: userTextContent },
                ...imagesToSend.map(url => ({
                    type: 'image_url',
                    image_url: { url, detail: 'low' },
                })),
            ];
            console.log(`🖼️  Including ${imagesToSend.length} customer image(s) for GPT vision (of ${customerImageUrls.length} total)`);
        } else {
            userMessageContent = userTextContent;
        }

        const gptOptions = {
            model: REPLY_MODEL,
            messages: [
                {
                    role: 'system',
                    content: getSystemPrompt(),
                },
                {
                    role: 'user',
                    content: userMessageContent,
                },
            ],
            max_completion_tokens: 600,
            temperature: 0.3,
        };

        const noArticlesMatched = articlesWithContent.length === 0;

        if (options.forceReply) {
            console.log(`💬  Conversation ${conversationId} — forceReply mode, escalation tool disabled`);
        } else if (botReplyCount >= escalationThreshold) {
            // Threshold reached — tool + strong nudge to stop looping
            gptOptions.tools = [escalationTool];
            gptOptions.tool_choice = 'auto';
            const escalationNudge = `\n\n---\n\n**⚠️ IMPORTANT: This conversation already has ${botReplyCount} bot replies. Review the customer's LATEST message carefully:\n- If the customer is asking a NEW question or topic that you CAN answer concretely from the articles above, go ahead and answer it — do NOT escalate a question you can solve.\n- If the customer is still stuck on the SAME issue that previous bot replies already tried to address, you MUST call the escalate_to_human tool. Do NOT keep asking more questions or repeating advice — a human teammate will investigate.**`;
            gptOptions.messages[1].content += escalationNudge;
            console.log(`🔄  Conversation ${conversationId} has ${botReplyCount} prior bot replies (threshold: ${escalationThreshold}) — escalation tool enabled + nudge`);
        } else if (noArticlesMatched) {
            // No articles matched — give the tool so the AI can properly defer
            gptOptions.tools = [escalationTool];
            gptOptions.tool_choice = 'auto';
            console.log(`🔍  Conversation ${conversationId} has 0 articles matched — escalation tool enabled (no nudge)`);
        } else {
            console.log(`💬  Conversation ${conversationId} has ${botReplyCount} prior bot replies (threshold: ${escalationThreshold}), ${articlesWithContent.length} articles — escalation tool disabled`);
        }

        const gptResponse = await openai.chat.completions.create(gptOptions);

        // Check if the model decided to escalate to a human
        const choice = gptResponse.choices[0];
        if (choice.finish_reason === 'tool_calls' || choice.message.tool_calls?.length > 0) {
            const toolCall = choice.message.tool_calls[0];
            if (toolCall.function.name === 'escalate_to_human') {
                let reason = 'No reason provided';
                try {
                    const args = JSON.parse(toolCall.function.arguments);
                    reason = args.reason || reason;
                } catch (_) { }
                console.log(`🚨  AI decided to escalate conversation ${conversationId} to human: "${reason}"`);
                return {
                    escalateToHuman: true,
                    escalationReason: reason,
                };
            }
        }

        const rawReply = choice.message.content.trim();

        // Parse ATTACH_ARTICLES directive from the AI response
        const attachMatch = rawReply.match(/ATTACH_ARTICLES:\s*(.+)/i);
        const suggestedReply = rawReply.replace(/\n*ATTACH_ARTICLES:.+/i, '').trim();

        // Determine which articles the AI wants to attach
        let selectedArticles = [];
        if (attachMatch && attachMatch[1].trim().toLowerCase() !== 'none') {
            const indices = attachMatch[1]
                .split(',')
                .map(s => parseInt(s.trim(), 10))
                .filter(n => !isNaN(n));

            selectedArticles = indices
                .map(i => articlesWithContent[i - 1]) // 1-indexed → 0-indexed
                .filter(a => a && !a.injected)
                .map(a => ({
                    title: a.title,
                    url: a.url,
                    score: parseFloat(a.score.toFixed(4)),
                    description: extractArticleDescription(a.content),
                }));

            console.log(`📎  AI selected ${selectedArticles.length} article(s) to attach: ${selectedArticles.map(a => `"${a.title}"`).join(', ')}`);
        } else {
            console.log(`📎  AI chose not to attach any articles`);
        }

        const primaryArticle = articlesWithContent[0];

        return {
            suggestedReply,
            primaryArticleTitle: primaryArticle.title,
            primaryArticleUrl: primaryArticle.url,
            similarityScore: parseFloat(primaryArticle.score.toFixed(4)),
            matchedArticles: selectedArticles,
        };
    } catch (error) {
        console.error(`❌  Error generating AI suggested reply for conversation ${conversationId}:`, error.message);
        return null;
    }
}

// ─── Feedback Loop ───────────────────────────────────────────────────────────

/**
 * Build a catalog of all existing articles from in-memory embeddings.
 * Returns a formatted string for GPT context.
 */
function getArticleCatalog() {
    return articleEmbeddings.map(a =>
        `- ${a.filePath} — "${a.title}"`
    ).join('\n');
}

/**
 * Process feedback on an AI suggested reply.
 * Analyzes the correction and recommends one of four actions:
 * create_article, update_article, update_prompt, or skip_query.
 *
 * @param {string} conversationId - The conversation ID to process feedback for
 * @param {string} correction - The reviewer's correction/explanation
 * @param {object} db - MongoDB database instance
 * @returns {Promise<object>} The feedback analysis result
 */
async function processFeedback(conversationId, correction, db) {
    // Step 1: Gather context from MongoDB
    const conversation = await db.collection('conversations').findOne({ id: conversationId });

    if (!conversation) {
        throw new Error(`Conversation ${conversationId} not found in database.`);
    }

    if (!conversation.aiSuggestedReply) {
        throw new Error(`Conversation ${conversationId} has no AI suggested reply to correct.`);
    }

    const { aiSuggestedReply, messages = [] } = conversation;
    console.log(`📋  Loaded conversation ${conversationId}`);
    console.log(`   AI reply: "${aiSuggestedReply.suggestedReply?.substring(0, 80)}…"`);
    console.log(`   Matched article: "${aiSuggestedReply.articleTitle}" (score: ${aiSuggestedReply.similarityScore})`);

    // Step 2: Load the matched article content
    let articleContent = null;
    if (aiSuggestedReply.articleTitle) {
        const matchedArticle = articleEmbeddings.find(a => a.title === aiSuggestedReply.articleTitle);
        if (matchedArticle) {
            const articlePath = path.join(ARTICLES_DIR, matchedArticle.filePath);
            try {
                articleContent = fs.readFileSync(articlePath, 'utf-8');
            } catch (err) {
                console.warn(`⚠️  Could not read article file: ${articlePath}`);
            }
        }
    }

    // Step 3: Build article catalog
    const articleCatalog = getArticleCatalog();

    // Step 4: Build conversation history (images not needed for feedback analysis)
    const { text: conversationHistory } = formatConversationHistory(messages);

    // Step 5: Read the current system prompt used for AI replies
    const currentSystemPrompt = getSystemPrompt();

    // Step 6: Call GPT with structured output
    const companyName = config.company.name;
    const gptResponse = await openai.chat.completions.create({
        model: REPLY_MODEL,
        messages: [
            {
                role: 'system',
                content: `You are an AI system improvement analyst for ${companyName} support.
A human reviewer has corrected an AI-generated reply. Your job is to analyze WHY the AI reply was wrong and recommend exactly ONE action to prevent the same mistake.

You will receive:
- The customer's conversation history
- The AI's suggested reply (which was wrong)
- The system prompt that was used to generate the AI reply
- The support article the AI used (if any)
- The reviewer's correction/explanation
- A list of all existing support articles

Based on your analysis, choose ONE action and provide SPECIFIC, ACTIONABLE output:

1. "create_article" — The topic is not covered by ANY existing article.
   Return: a suggested title, best-fit category (from the existing categories), and a DETAILED content outline with sections, key points, and step-by-step instructions that a writer can immediately use to draft the article.

2. "update_article" — An existing article covers this topic but has wrong, missing, or outdated information.
   Return: which article (by title), exactly what sentences/sections are wrong or missing, and the EXACT text to add or replace (write it out, don't just describe it).

3. "update_prompt" — The article content was correct, but the AI misinterpreted it or responded inappropriately due to its system prompt.
   Return: what the AI did wrong, and the EXACT rule to add to the system prompt — write the complete rule text that can be copy-pasted into the prompt file.

4. "skip_query" — This type of query should NOT receive an AI reply.
   Return: a description of the query pattern to skip, the reasoning, AND the EXACT rule to add to the system prompt to make the AI skip these queries — write the complete rule text that can be copy-pasted.

IMPORTANT: Every suggestion must include concrete, copy-pasteable text — not vague descriptions. A human should be able to act on your output immediately without further interpretation.`,
            },
            {
                role: 'user',
                content: [
                    `## Conversation History\n\n${conversationHistory || '(no history available)'}`,
                    `\n---\n\n## AI Suggested Reply (INCORRECT)\n\n${aiSuggestedReply.suggestedReply}`,
                    `\n---\n\n## Current System Prompt\n\n${currentSystemPrompt}`,
                    articleContent
                        ? `\n---\n\n## Article Used\n\nTitle: ${aiSuggestedReply.articleTitle}\nURL: ${aiSuggestedReply.articleUrl}\n\n${articleContent}`
                        : `\n---\n\n## Article Used\n\n(No article was matched)`,
                    `\n---\n\n## Existing Articles\n\n${articleCatalog}`,
                    `\n---\n\n## Reviewer's Correction\n\n"${correction}"`,
                ].join('\n'),
            },
        ],
        response_format: {
            type: 'json_schema',
            json_schema: {
                name: 'feedback_analysis',
                strict: true,
                schema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['create_article', 'update_article', 'update_prompt', 'skip_query'],
                            description: 'The recommended action to take',
                        },
                        confidence: {
                            type: 'number',
                            description: 'Confidence score from 0.0 to 1.0',
                        },
                        reasoning: {
                            type: 'string',
                            description: 'Brief explanation of why this action was chosen',
                        },
                        suggestion: {
                            type: 'object',
                            description: 'Action-specific suggestion details. Fill in all fields; use empty string for fields not relevant to the chosen action.',
                            properties: {
                                title: { type: 'string', description: 'For create_article: suggested article title' },
                                category: { type: 'string', description: 'For create_article: best-fit category folder' },
                                contentOutline: { type: 'string', description: 'For create_article: detailed markdown outline with sections, key points, and step-by-step instructions' },
                                articleTitle: { type: 'string', description: 'For update_article: title of the article to update' },
                                whatIsWrong: { type: 'string', description: 'For update_article: exactly what sentences/sections are wrong or missing' },
                                suggestedChanges: { type: 'string', description: 'For update_article: the EXACT text to add or replace — copy-pasteable' },
                                issue: { type: 'string', description: 'For update_prompt / skip_query: what the AI did wrong' },
                                promptRule: { type: 'string', description: 'For update_prompt / skip_query: the EXACT complete rule text to add to the system prompt — copy-pasteable' },
                                queryPattern: { type: 'string', description: 'For skip_query: description of the query pattern to skip' },
                                reason: { type: 'string', description: 'For skip_query: why these queries need human attention' },
                            },
                            required: ['title', 'category', 'contentOutline', 'articleTitle', 'whatIsWrong', 'suggestedChanges', 'issue', 'promptRule', 'queryPattern', 'reason'],
                            additionalProperties: false,
                        },
                    },
                    required: ['action', 'confidence', 'reasoning', 'suggestion'],
                    additionalProperties: false,
                },
            },
        },
        max_completion_tokens: 1500,
        temperature: 0.3,
    });

    const result = JSON.parse(gptResponse.choices[0].message.content);

    // Step 7: Store in MongoDB
    const feedbackDoc = {
        conversationId,
        correction,
        originalReply: {
            suggestedReply: aiSuggestedReply.suggestedReply,
            articleTitle: aiSuggestedReply.articleTitle,
            articleUrl: aiSuggestedReply.articleUrl,
            similarityScore: aiSuggestedReply.similarityScore,
        },
        action: result.action,
        confidence: result.confidence,
        reasoning: result.reasoning,
        suggestion: result.suggestion,
        status: 'pending',
        created_at: new Date(),
    };

    await db.collection('ai_feedback').insertOne(feedbackDoc);
    console.log(`💾  Feedback saved to ai_feedback collection`);

    return result;
}

function isInitialized() {
    return articleEmbeddings.length > 0;
}

module.exports = {
    init,
    isInitialized,
    findRelevantArticles,
    generateAiSuggestedReply,
    getArticleCatalog,
    processFeedback,
};
