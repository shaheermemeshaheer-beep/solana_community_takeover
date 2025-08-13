import 'dotenv/config';
import axios from 'axios';
import express from 'express';
import fs from 'fs';

const NULL_ADDR = '11111111111111111111111111111111';

// Load config from env (Render dashboard recommended)
const HELIUS_API_KEY     = process.env.HELIUS_API_KEY || '';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID   = process.env.TELEGRAM_CHAT_ID || '';
const CHECK_INTERVAL_SEC = Number(process.env.CHECK_INTERVAL_SEC || 300); // default 5 minutes
const PORT               = Number(process.env.PORT || 3000);

// Optional: WATCHLIST (comma separated mints) and MINTS_URL (public file with mints)
// We'll also attempt to fetch Helius token index and filter last 7 days.
const WATCHLIST = (process.env.WATCHLIST || '').split(',').map(s => s.trim()).filter(Boolean);
const MINTS_URL = process.env.MINTS_URL || ''; // optional external list

// persistence for alerted mints
const DB_FILE = './alerted.json';
let alerted = new Set();
try {
  if (fs.existsSync(DB_FILE)) {
    alerted = new Set(JSON.parse(fs.readFileSync(DB_FILE, 'utf-8')));
  }
} catch (_) {}

// Express health endpoint (Render uses this to keep app healthy)
const app = express();
app.get('/', (_, res) => res.status(200).send('Solana Takeover Watcher (7-day) ✅'));
app.listen(PORT, () => console.log(`[server] listening on :${PORT}`));

function saveAlerted() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify([...alerted], null, 2)); }
  catch (e) { console.warn('[warn] saveAlerted:', e.message); }
}

async function sendTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log('[tg] missing token/chat id; not sending:', text);
    return false;
  }
  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    const resp = await axios.post(url, { chat_id: TELEGRAM_CHAT_ID, text }, { timeout: 15000 });
    return !!resp.data?.ok;
  } catch (e) {
    console.error('[tg] error:', e.message);
    return false;
  }
}

// Attempt to fetch tokens from Helius token index endpoint (best-effort).
// We will try a couple of possible fields to determine creation time.
async function fetchHeliusTokens() {
  if (!HELIUS_API_KEY) return [];
  const url = `https://api.helius.xyz/v0/tokens?api-key=${HELIUS_API_KEY}`;
  try {
    const { data } = await axios.get(url, { timeout: 20000 });
    if (!Array.isArray(data)) return [];
    return data;
  } catch (e) {
    console.error('[helius index] fetch error:', e.message);
    return [];
  }
}

// Optional: fetch external mint list (newline or CSV)
async function fetchExternalMints() {
  if (!MINTS_URL) return [];
  try {
    const { data } = await axios.get(MINTS_URL, { timeout: 15000 });
    return String(data).split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  } catch (e) {
    console.error('[mints_url] fetch error:', e.message);
    return [];
  }
}

// For a given mint, fetch parsed account info to get mint & freeze authority
async function getMintAuthorities(mint) {
  const url = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;
  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'getParsedAccountInfo',
    params: [mint, { encoding: 'jsonParsed' }]
  };
  try {
    const { data } = await axios.post(url, payload, { timeout: 25000 });
    const value = data?.result?.value;
    if (!value) return { ok: false };

    const parsed = value?.data?.parsed;
    if (!parsed || parsed?.type !== 'mint') return { ok: false };

    let mintAuthority   = parsed?.info?.mintAuthority ?? null;
    let freezeAuthority = parsed?.info?.freezeAuthority ?? null;

    if (mintAuthority === NULL_ADDR) mintAuthority = null;
    if (freezeAuthority === NULL_ADDR) freezeAuthority = null;

    return { ok: true, mintAuthority, freezeAuthority };
  } catch (e) {
    console.error('[helius rpc] error for', mint, e.message);
    return { ok: false };
  }
}

// Helper: is timestamp within last N days
function withinLastNDays(tsSeconds, n) {
  if (!tsSeconds) return false;
  const tsMs = Number(tsSeconds) * 1000;
  const now = Date.now();
  const nMs = n * 24 * 60 * 60 * 1000;
  return (now - tsMs) <= nMs;
}

// Build a candidate mint list: WATCHLIST + external + tokens from Helius index filtered by creation/first seen in last 7 days
async function buildTargets() {
  const targets = new Set(WATCHLIST);

  // external
  const external = await fetchExternalMints();
  for (const m of external) targets.add(m);

  // try Helius token index (best-effort)
  const tokens = await fetchHeliusTokens();
  const sevenDays = 7;
  for (const t of tokens) {
    // possible fields: t.createdAt, t.created_at, t.mintTime, t.timestamp, t.firstSeen, t.date
    const possible = [t.createdAt, t.created_at, t.mintTime, t.timestamp, t.firstSeen, t.first_seen, t.date];
    let isRecent = false;
    for (const p of possible) {
      if (!p) continue;
      // some fields may be ISO strings or seconds since epoch
      if (typeof p === 'number') {
        if (withinLastNDays(p, sevenDays)) { isRecent = true; break; }
      } else if (typeof p === 'string') {
        // try parse int
        const asNum = Number(p);
        if (!Number.isNaN(asNum) && withinLastNDays(asNum, sevenDays)) { isRecent = true; break; }
        // try parse date string
        const d = Date.parse(p);
        if (!Number.isNaN(d)) {
          if ((Date.now() - d) <= sevenDays * 24 * 60 * 60 * 1000) { isRecent = true; break; }
        }
      }
    }
    if (isRecent && t.mint) {
      targets.add(t.mint);
    }
  }

  return Array.from(targets);
}

async function checkOnce() {
  if (!HELIUS_API_KEY) {
    console.log('❗ Set HELIUS_API_KEY in environment variables.');
    return;
  }

  const targets = await buildTargets();
  if (targets.length === 0) {
    console.log('ℹ️ No targets found. Set WATCHLIST or MINTS_URL or ensure Helius index is accessible.');
    return;
  }

  console.log(`🔍 Checking ${targets.length} mint(s) (including last 7 days tokens)...`);
  for (const mint of targets) {
    try {
      const res = await getMintAuthorities(mint);
      if (!res.ok) {
        console.log(`– Skipped (not a mint or not found): ${mint}`);
        continue;
      }
      const { mintAuthority, freezeAuthority } = res;
      const isTakenOver = (mintAuthority === null) && (freezeAuthority === null);

      if (isTakenOver) {
        if (!alerted.has(mint)) {
          const msg =
`🚨 Community takeover detected!

Mint: ${mint}
Mint Authority: None
Freeze Authority: None

#Solana #SPL`;
          const sent = await sendTelegram(msg);
          console.log(sent ? `✅ Alert sent: ${mint}` : `⚠️ Failed to send alert: ${mint}`);
          alerted.add(mint);
          saveAlerted();
        } else {
          console.log(`• Already alerted: ${mint}`);
        }
      } else {
        console.log(`– Not taken over: ${mint} (mintAuth=${mintAuthority ? 'set' : 'None'}, freezeAuth=${freezeAuthority ? 'set' : 'None'})`);
      }
    } catch (e) {
      console.error('❌ loop error:', e.message);
    }
  }
}

console.log('▶️ Solana Community Takeover Watcher (7-day) started.');
console.log('   Interval', CHECK_INTERVAL_SEC, 'sec | Health: GET /');

await checkOnce();
setInterval(checkOnce, CHECK_INTERVAL_SEC * 1000);