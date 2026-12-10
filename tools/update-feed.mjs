// Grows feed.json for the Funny Videos tab using the official YouTube Data API v3.
// Runs on a schedule (see funny-feed.yml), never inside the app, so the API key stays secret and the
// daily quota (10,000 units; each search costs 100) is spent once, not per user.
//
// Each run: runs a few searches (rotating by day), ADDS new results to the existing pool, re-checks the
// whole pool (1 unit per 50 videos) and drops anything deleted/private/no longer embeddable.
//
// Usage: YOUTUBE_API_KEY=... node tools/funny-feed/update-feed.mjs [outFile]
import { readFile, writeFile } from 'node:fs/promises';

const KEY = process.env.YOUTUBE_API_KEY;
if (!KEY) throw new Error('Set YOUTUBE_API_KEY');
const OUT = process.argv[2] ?? 'feed.json';

const QUERIES = [
  'funny baby', 'baby laughing', 'funny babies compilation', 'toddler funny moments',
  'baby tries lemon first time', 'baby first time tasting food', 'toddler fails', 'baby reacts to dog',
  'twin babies talking', 'baby giggling', 'toddler says funny things', 'baby dancing',
  'baby hiccups funny', 'baby meets cat', 'toddler tantrum funny', 'baby learning to walk fails',
  'baby sneezing funny', 'baby and puppy', 'toddler singing funny', 'baby first snow reaction',
  'baby laughs at dad', 'baby funny reaction', 'toddler logic', 'baby surprised reaction',
];
const ORDERS = ['viewCount', 'relevance', 'rating'];
const QUERIES_PER_RUN = 4;       // 400 quota units/day
const MAX_POOL = 1500;
const MIN_VIEWS = 20_000;
const MAX_SECONDS = 4 * 60;
const BLOCKED_CHANNELS = new Set([]); // add channel ids you never want to show

const api = async (path, params) => {
  const url = `https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...params, key: KEY })}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
};

const seconds = iso => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? '');
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : Infinity;
};

// existing pool
let pool = [];
try {
  pool = JSON.parse(await readFile(OUT, 'utf8')).videos ?? [];
} catch { /* first run */ }

// today's searches
const day = Math.floor(Date.now() / 86_400_000);
const candidates = new Set();
for (let i = 0; i < QUERIES_PER_RUN; i++) {
  const q = QUERIES[(day * QUERIES_PER_RUN + i) % QUERIES.length];
  const order = ORDERS[(day + i) % ORDERS.length];
  const years = 1 + ((day + i) % 5); // vary the window so repeats of a query surface different videos
  const publishedAfter = new Date(Date.now() - years * 365 * 86_400_000).toISOString();
  try {
    const data = await api('search', {
      part: 'snippet', q, type: 'video', maxResults: '50', order,
      videoEmbeddable: 'true', videoSyndicated: 'true', safeSearch: 'strict',
      videoDuration: 'short', relevanceLanguage: 'en', publishedAfter,
    });
    for (const item of data.items ?? []) candidates.add(item.id.videoId);
    console.log(`"${q}" (${order}, ${years}y): ${data.items?.length ?? 0} results`);
  } catch (e) {
    console.warn(`search "${q}" failed:`, e.message);
  }
}

// validate old + new together
const all = [...new Set([...pool.map(v => v.id), ...candidates])];
const kept = new Map();
for (let i = 0; i < all.length; i += 50) {
  const data = await api('videos', { part: 'snippet,statistics,status,contentDetails', id: all.slice(i, i + 50).join(',') });
  for (const v of data.items ?? []) {
    const ok =
      v.status?.embeddable && v.status?.privacyStatus === 'public' &&
      !v.contentDetails?.contentRating?.ytRating && // age-restricted
      seconds(v.contentDetails?.duration) <= MAX_SECONDS &&
      !BLOCKED_CHANNELS.has(v.snippet.channelId) &&
      Number(v.statistics?.viewCount ?? 0) >= MIN_VIEWS;
    if (ok) {
      // Shorts are portrait; the app uses a tall player for them.
      const short = seconds(v.contentDetails?.duration) <= 60 || /#shorts?\b/i.test(v.snippet.title);
      kept.set(v.id, { id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, ...(short && { short: true }) });
    }
  }
}

// keep the oldest-known first so a full pool drops the oldest, not today's finds
const known = new Set(pool.map(v => v.id));
const merged = [...pool.filter(v => kept.has(v.id)).map(v => kept.get(v.id)), ...[...kept.values()].filter(v => !known.has(v.id))];
const videos = merged.slice(-MAX_POOL);

await writeFile(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), videos }, null, 2));
console.log(`Pool: ${videos.length} videos (${videos.length - pool.length >= 0 ? '+' : ''}${videos.length - pool.length}) -> ${OUT}`);
