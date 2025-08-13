Render-ready Solana Community Takeover Watcher (last 7 days)
================================================================

What it does
------------
- Fetches tokens from Helius token index (best-effort) and optional external mint list.
- Filters tokens created/first-seen within last 7 days.
- Checks each token mint's mintAuthority and freezeAuthority via Helius RPC.
- If both authorities are null -> treats as community takeover and sends Telegram alert.
- Persists alerted mints in alerted.json to avoid duplicates.

Files
-----
- package.json
- index.js
- .env.example

Setup (Render.com)
-------------------
1. Create a new Web Service on Render (Free plan) and connect your repo or upload files.
2. Set Environment Variables in Render dashboard (Environment):
   - HELIUS_API_KEY (required)
   - TELEGRAM_BOT_TOKEN (required)
   - TELEGRAM_CHAT_ID (required)
   - WATCHLIST (optional, comma-separated)
   - MINTS_URL (optional, public URL with newline or CSV of mints)
   - CHECK_INTERVAL_SEC (optional, default 300 seconds)
3. Start the service. The health endpoint is at `/`.

Local test
----------
- Install dependencies:
  npm install
- Create a .env file with the variables from .env.example
- Run:
  node index.js

Notes
-----
- Helius token index endpoint and fields can vary; the script uses multiple possible timestamp fields to detect recent tokens (best-effort).
- If you want automatic discovery from other sources (e.g. Birdeye), I can add that integration.
