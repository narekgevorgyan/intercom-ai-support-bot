#!/usr/bin/env node

/**
 * One-time script to generate OpenAI embeddings for all support articles.
 * Reads markdown files from src/support_articles/, embeds them with
 * text-embedding-3-small, and saves results to src/data/article_embeddings.json.
 *
 * Usage:  node scripts/generate-embeddings.js
 * Requires: OPENAI_API_KEY in .env
 */

const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const dotenv = require('dotenv');

dotenv.config();

if (!process.env.OPENAI_API_KEY) {
    console.error('❌  OPENAI_API_KEY is not set in .env');
    process.exit(1);
}

const config = require('../src/config');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const ARTICLES_DIR = path.join(__dirname, '..', 'src', 'support_articles');
const OUTPUT_FILE = path.join(__dirname, '..', 'src', 'data', 'article_embeddings.json');
const EMBEDDING_MODEL = config.models.embedding;
const BATCH_SIZE = 20; // embed 20 articles at a time to stay within rate limits
const MAX_CHARS = 8000; // max body chars to include in the embedding text (text-embedding-3-small supports ~8K tokens)

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Recursively find all .md files under a directory */
function findMarkdownFiles(dir) {
    const results = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...findMarkdownFiles(fullPath));
        } else if (entry.name.endsWith('.md')) {
            results.push(fullPath);
        }
    }
    return results;
}

/** Parse a markdown article file and extract metadata */
function parseArticle(filePath) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    // Title: first line starting with #
    let title = '';
    for (const line of lines) {
        if (line.startsWith('# ')) {
            title = line.replace(/^#\s+/, '').trim();
            break;
        }
    }

    // Original URL: look for the "**Original article:**" line
    let url = '';
    const urlMatch = content.match(/\*\*Original article:\*\*\s*\[.*?\]\((.*?)\)/);
    if (urlMatch) {
        url = urlMatch[1];
    }

    // Category: folder name relative to support_articles
    const relativePath = path.relative(ARTICLES_DIR, filePath);
    const category = path.dirname(relativePath);

    // Body: everything after the title and URL line, trimmed
    // Remove the title line and the "Original article" line for cleaner text
    let body = content
        .replace(/^#\s+.*$/m, '')
        .replace(/\*\*Original article:\*\*.*$/m, '')
        .replace(/^>\s+.*$/m, '') // remove description blockquote too (it's in the body)
        .trim();

    // Truncate body for embedding
    if (body.length > MAX_CHARS) {
        body = body.substring(0, MAX_CHARS);
    }

    // Text to embed: combine title + category + body for rich context
    const embeddingText = `Title: ${title}\nCategory: ${category}\n\n${body}`;

    return {
        title,
        url,
        category,
        filePath: relativePath,
        embeddingText,
    };
}

/** Sleep helper for rate limiting */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
    console.log('🚀  Generating embeddings for support articles…\n');

    // 1. Find all articles
    const mdFiles = findMarkdownFiles(ARTICLES_DIR);
    console.log(`📝  Found ${mdFiles.length} markdown files\n`);

    // 2. Parse all articles
    const articles = mdFiles.map(parseArticle);

    // 3. Embed in batches
    const results = [];
    for (let i = 0; i < articles.length; i += BATCH_SIZE) {
        const batch = articles.slice(i, i + BATCH_SIZE);
        const batchTexts = batch.map((a) => a.embeddingText);

        console.log(`   ↳ Embedding batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(articles.length / BATCH_SIZE)} (${batch.length} articles)…`);

        const response = await openai.embeddings.create({
            model: EMBEDDING_MODEL,
            input: batchTexts,
        });

        for (let j = 0; j < batch.length; j++) {
            results.push({
                title: batch[j].title,
                url: batch[j].url,
                category: batch[j].category,
                filePath: batch[j].filePath,
                embedding: response.data[j].embedding,
            });
        }

        // Small delay between batches to be kind to rate limits
        if (i + BATCH_SIZE < articles.length) {
            await sleep(500);
        }
    }

    // 4. Write output
    fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(results, null, 2), 'utf-8');

    console.log(`\n✅  Done! ${results.length} article embeddings saved to ${path.relative(process.cwd(), OUTPUT_FILE)}`);
    console.log(`   File size: ${(fs.statSync(OUTPUT_FILE).size / 1024 / 1024).toFixed(2)} MB`);
}

main().catch((err) => {
    console.error('❌  Error:', err.message || err);
    process.exit(1);
});
