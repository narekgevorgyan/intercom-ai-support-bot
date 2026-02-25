#!/bin/bash

# Usage: ./start.sh [--skip-sync]
#   --skip-sync   Skip downloading articles and regenerating embeddings

SKIP_SYNC=false
for arg in "$@"; do
  case $arg in
    --skip-sync) SKIP_SYNC=true ;;
  esac
done

# Pull latest changes from git
echo "Pulling latest changes..."
git pull

# Load environment variables
if [ -f .env ]; then
  export $(grep -v '^#' .env | xargs)
else
  echo "Warning: .env file not found"
fi

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install
fi

# Sync articles & embeddings (unless --skip-sync)
if [ "$SKIP_SYNC" = false ]; then
  echo ""
  echo "Syncing articles from Intercom and regenerating embeddings..."
  node scripts/sync-articles.js
  if [ $? -ne 0 ]; then
    echo "Warning: Article sync failed, continuing with existing embeddings"
  fi
else
  echo "Skipping article sync (--skip-sync)"
fi

# Restart the server using PM2 (handles stopping old process automatically)
pm2 restart ecosystem.config.js --update-env || pm2 start ecosystem.config.js
