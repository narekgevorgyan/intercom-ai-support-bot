#!/usr/bin/env node

/**
 * Script to download all Intercom Help Center articles,
 * convert them to Markdown, and save them organized by collection (category).
 *
 * Usage:  node scripts/download-articles.js
 * Requires: INTERCOM_ACCESS_TOKEN in .env
 */

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config();

const TOKEN = process.env.INTERCOM_ACCESS_TOKEN;
if (!TOKEN) {
    console.error('❌  INTERCOM_ACCESS_TOKEN is not set in .env');
    process.exit(1);
}

const API_BASE = 'https://api.intercom.io';
const HEADERS = {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Intercom-Version': '2.10',
};

const OUTPUT_DIR = path.join(__dirname, '..', 'src', 'support_articles');

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Slugify a string into a safe file/folder name */
function slugify(text) {
    return text
        .toString()
        .toLowerCase()
        .trim()
        .replace(/&/g, '-and-')
        .replace(/[^\w\s-]/g, '')
        .replace(/[\s_]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/** Very lightweight HTML ➜ Markdown converter (no external deps) */
function htmlToMarkdown(html) {
    if (!html) return '';

    let md = html;

    // Remove style and script tags with contents
    md = md.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
    md = md.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');

    // Headings
    md = md.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n');
    md = md.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n');
    md = md.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n');
    md = md.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, '\n#### $1\n');
    md = md.replace(/<h5[^>]*>([\s\S]*?)<\/h5>/gi, '\n##### $1\n');
    md = md.replace(/<h6[^>]*>([\s\S]*?)<\/h6>/gi, '\n###### $1\n');

    // Bold / Italic / Strikethrough
    md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
    md = md.replace(/<(em|i)([^>]*)>([\s\S]*?)<\/\1>/gi, '*$3*');
    md = md.replace(/<(del|s|strike)[^>]*>([\s\S]*?)<\/\1>/gi, '~~$2~~');

    // Links
    md = md.replace(/<a[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');

    // Images
    md = md.replace(/<img[^>]+src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, '![$2]($1)');
    md = md.replace(/<img[^>]+alt="([^"]*)"[^>]+src="([^"]*)"[^>]*\/?>/gi, '![$1]($2)');
    md = md.replace(/<img[^>]+src="([^"]*)"[^>]*\/?>/gi, '![]($1)');

    // Code blocks
    md = md.replace(/<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, '\n```\n$1\n```\n');
    md = md.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, '\n```\n$1\n```\n');
    md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');

    // Blockquote
    md = md.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, content) => {
        return content
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n');
    });

    // Unordered lists
    md = md.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_, inner) => {
        return inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n') + '\n';
    });

    // Ordered lists
    let counter = 0;
    md = md.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_, inner) => {
        counter = 0;
        return (
            inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, () => {
                // the replacement uses the match but we capture via the outer regex
                return '';
            }) + '\n'
        );
    });
    // re-do ordered list items properly
    md = md.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_, inner) => {
        let i = 0;
        return inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (__, text) => {
            i++;
            return `${i}. ${text}\n`;
        }) + '\n';
    });

    // Horizontal rule
    md = md.replace(/<hr[^>]*\/?>/gi, '\n---\n');

    // Line breaks
    md = md.replace(/<br\s*\/?>/gi, '\n');

    // Paragraphs
    md = md.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '\n$1\n');

    // Divs → newlines
    md = md.replace(/<div[^>]*>([\s\S]*?)<\/div>/gi, '\n$1\n');

    // Tables (robust support — keeps each row on a single line for LLM readability)
    md = md.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, tableContent) => {
        let result = '\n';
        const rows = tableContent.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) || [];
        rows.forEach((row, rowIndex) => {
            const cells = row.match(/<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi) || [];
            const cellTexts = cells.map((c) => {
                // Convert <br> to semicolons before stripping tags so multiline info stays readable
                let text = c.replace(/<br\s*\/?>/gi, '; ');
                // Strip all remaining HTML tags
                text = text.replace(/<[^>]+>/g, '');
                // Decode HTML entities inside cells
                text = text.replace(/&amp;/g, '&')
                    .replace(/&lt;/g, '<')
                    .replace(/&gt;/g, '>')
                    .replace(/&quot;/g, '"')
                    .replace(/&#39;/g, "'")
                    .replace(/&nbsp;/g, ' ')
                    .replace(/&#x2F;/g, '/');
                // Remove zero-width spaces and other invisible unicode
                text = text.replace(/[\u200B\u200C\u200D\uFEFF]/g, '');
                // Collapse all whitespace (newlines, tabs, multiple spaces) into single spaces
                text = text.replace(/\s+/g, ' ').trim();
                return text;
            });
            result += '| ' + cellTexts.join(' | ') + ' |\n';
            if (rowIndex === 0) {
                result += '| ' + cellTexts.map(() => '---').join(' | ') + ' |\n';
            }
        });
        return result + '\n';
    });

    // Strip remaining HTML tags
    md = md.replace(/<[^>]+>/g, '');

    // Decode common HTML entities
    md = md.replace(/&amp;/g, '&');
    md = md.replace(/&lt;/g, '<');
    md = md.replace(/&gt;/g, '>');
    md = md.replace(/&quot;/g, '"');
    md = md.replace(/&#39;/g, "'");
    md = md.replace(/&nbsp;/g, ' ');
    md = md.replace(/&#x2F;/g, '/');

    // Remove zero-width spaces and other invisible unicode characters
    md = md.replace(/[\u200B\u200C\u200D\uFEFF]/g, '');

    // Collapse excessive blank lines
    md = md.replace(/\n{3,}/g, '\n\n');

    return md.trim();
}

// ─── API Calls ──────────────────────────────────────────────────────────────

/** Fetch all collections (categories) from Intercom Help Center */
async function fetchCollections() {
    const collections = [];
    let nextPage = `${API_BASE}/help_center/collections`;

    while (nextPage) {
        const res = await axios.get(nextPage, { headers: HEADERS });
        const data = res.data;
        if (data.data) collections.push(...data.data);

        nextPage = data.pages && data.pages.next ? data.pages.next : null;
    }

    console.log(`📚  Fetched ${collections.length} collections`);
    return collections;
}

/** Fetch all sections from Intercom Help Center */
async function fetchSections() {
    const sections = [];
    let nextPage = `${API_BASE}/help_center/sections`;

    while (nextPage) {
        try {
            const res = await axios.get(nextPage, { headers: HEADERS });
            const data = res.data;
            if (data.data) sections.push(...data.data);
            nextPage = data.pages && data.pages.next ? data.pages.next : null;
        } catch (err) {
            // Sections endpoint may not exist on all plans
            console.log('ℹ️  Sections endpoint not available, skipping.');
            break;
        }
    }

    console.log(`📂  Fetched ${sections.length} sections`);
    return sections;
}

/** Fetch all articles with pagination */
async function fetchArticles() {
    const articles = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
        const url = `${API_BASE}/articles?page=${page}&per_page=50`;
        const res = await axios.get(url, { headers: HEADERS });
        const data = res.data;

        if (data.data && data.data.length > 0) {
            articles.push(...data.data);
            console.log(`   ↳ page ${page}: ${data.data.length} articles (total so far: ${articles.length}/${data.total_count || '?'})`);
        }

        // Check if there are more pages
        if (data.pages && data.pages.next) {
            page++;
        } else {
            hasMore = false;
        }
    }

    console.log(`📝  Fetched ${articles.length} articles total`);
    return articles;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
    console.log('🚀  Starting Intercom article download…\n');

    // 1. Fetch collections & sections to build a lookup map
    const collections = await fetchCollections();
    const sections = await fetchSections();

    // Build lookup maps: id → name
    const collectionMap = {};
    for (const col of collections) {
        collectionMap[col.id] = col.name || `collection-${col.id}`;
    }

    const sectionMap = {};           // section id → { name, parentId (collection id) }
    for (const sec of sections) {
        sectionMap[sec.id] = {
            name: sec.name || `section-${sec.id}`,
            parentId: sec.parent_id,
        };
    }

    // 2. Fetch all articles
    const articles = await fetchArticles();

    // 3. Clear & recreate output directory
    if (fs.existsSync(OUTPUT_DIR)) {
        fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });

    // 4. Write each article as Markdown, organized by collection/section
    let written = 0;
    let skipped = 0;

    for (const article of articles) {
        // Only include published articles
        if (article.state && article.state !== 'published') {
            skipped++;
            continue;
        }

        // Determine folder path based on parent (collection or section)
        let folderName = 'uncategorized';
        const parentId = article.parent_id;
        const parentType = article.parent_type;

        if (parentType === 'collection' && collectionMap[parentId]) {
            folderName = slugify(collectionMap[parentId]);
        } else if (parentType === 'section' && sectionMap[parentId]) {
            const section = sectionMap[parentId];
            const collectionName = collectionMap[section.parentId]
                ? slugify(collectionMap[section.parentId])
                : 'uncategorized';
            const sectionName = slugify(section.name);
            folderName = path.join(collectionName, sectionName);
        } else if (collectionMap[parentId]) {
            folderName = slugify(collectionMap[parentId]);
        }

        const dir = path.join(OUTPUT_DIR, folderName);
        fs.mkdirSync(dir, { recursive: true });

        // Build markdown content
        const title = article.title || 'Untitled';
        const description = article.description || '';
        const body = htmlToMarkdown(article.body || '');
        const articleUrl = article.url || '';

        let mdContent = `# ${title}\n\n`;
        if (articleUrl) {
            mdContent += `**Original article:** [${title}](${articleUrl})\n\n`;
        }
        if (description) {
            mdContent += `> ${description}\n\n`;
        }
        mdContent += body + '\n';

        const filename = slugify(title) || `article-${article.id}`;
        const filePath = path.join(dir, `${filename}.md`);

        fs.writeFileSync(filePath, mdContent, 'utf-8');
        written++;
    }

    console.log(`\n✅  Done! ${written} articles saved to ${path.relative(process.cwd(), OUTPUT_DIR)}`);
    if (skipped > 0) {
        console.log(`⏭️   Skipped ${skipped} non-published articles`);
    }

    // Print folder structure
    console.log('\n📁  Folder structure:');
    printTree(OUTPUT_DIR, '   ');
}

/** Recursively print a directory tree */
function printTree(dir, indent) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
        if (entry.isDirectory()) {
            console.log(`${indent}📂 ${entry.name}/`);
            printTree(path.join(dir, entry.name), indent + '   ');
        } else {
            console.log(`${indent}📄 ${entry.name}`);
        }
    }
}

main().catch((err) => {
    console.error('❌  Error:', err.message || err);
    if (err.response) {
        console.error('   Status:', err.response.status);
        console.error('   Data:', JSON.stringify(err.response.data, null, 2));
    }
    process.exit(1);
});
