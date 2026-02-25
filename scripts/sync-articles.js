#!/usr/bin/env node

/**
 * Downloads all Intercom Help Center articles and regenerates vector embeddings
 * in a single step. Combines download-articles.js + generate-embeddings.js.
 *
 * Usage:  node scripts/sync-articles.js
 * Requires: INTERCOM_ACCESS_TOKEN and OPENAI_API_KEY in .env
 */

const { execSync } = require('child_process');
const path = require('path');

const SCRIPTS_DIR = __dirname;

function run(scriptName) {
    const scriptPath = path.join(SCRIPTS_DIR, scriptName);
    console.log(`\n${'═'.repeat(60)}`);
    console.log(`▶  Running ${scriptName}…`);
    console.log(`${'═'.repeat(60)}\n`);
    execSync(`node "${scriptPath}"`, { stdio: 'inherit' });
}

async function main() {
    const startTime = Date.now();

    console.log('🔄  Syncing articles: download from Intercom → regenerate embeddings\n');

    // Step 1: Download articles from Intercom
    run('download-articles.js');

    // Step 2: Regenerate embeddings from the downloaded articles
    run('generate-embeddings.js');

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n${'═'.repeat(60)}`);
    console.log(`✅  All done! Articles downloaded and embeddings regenerated in ${elapsed}s`);
    console.log(`${'═'.repeat(60)}\n`);
}

main().catch((err) => {
    console.error('\n❌  Sync failed:', err.message || err);
    process.exit(1);
});
