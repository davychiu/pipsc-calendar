#!/usr/bin/env node
// Sync PIPSC events into data/events.json.
//
//   node src/sync.mjs                incremental (index via modified_after, fetch changed pages)
//   node src/sync.mjs --full         full index sweep (also prunes deleted events
//                                    and retries a bounded set of missing pages)
//   node src/sync.mjs --limit 20     cap detail-page fetches (for testing)
//
// A detail page is (re)scraped when it is new, its REST `modified` changed,
// it is upcoming (by its stored date, or the date the current prose parser
// finds in its stored text) and was last scraped over RESCRAPE_UPCOMING_DAYS
// ago (page content can change without a `modified` bump), or it is a missing (404)
// page due for a retry (see missingRetryDue).
//
// Politeness: serialized detail fetches with a delay; incremental runs touch
// a few dozen pages per day.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import { parseEventPage, parseProseEvent, withProseFallback } from './parse-event.mjs';

const decodeEntities = (s) => cheerio.load(`<x>${s ?? ''}</x>`)('x').text().trim();

const API = 'https://pipsc.ca/wp-json/wp/v2';
const UA = 'pipsc-better-calendar (member event mirror; github.com/davychiu)';
const DATA_DIR = new URL('../data/', import.meta.url);
const EVENTS_FILE = new URL('events.json', DATA_DIR);
const TERMS_FILE = new URL('terms.json', DATA_DIR);
const STATE_FILE = new URL('state.json', DATA_DIR);
const DELAY_MS = 700;
const TAXONOMIES = ['region', 'group', 'employer', 'chapter'];
const DAY_MS = 86400_000;
const RESCRAPE_UPCOMING_DAYS = 7;
// A page that 404s is retried on every run for this long (catches pages that
// 404 briefly right after publication)...
const MISSING_GRACE_DAYS = 14;
// ...then with backoff (missingRetryDue), at most this many per run, least
// recently checked first, so a large backlog cycles through over a few weeks
// instead of one run fetching ~1,500 pages (~35 min at ~1.5 s/page, past the
// 30 min CI job limit).
const MISSING_INCREMENTAL_RETRY_CAP = 40;
const MISSING_FULL_RETRY_CAP = 300;
// --full refuses to prune if it would drop more than this share of the store
// (an empty or truncated index must not wipe data/).
const MAX_PRUNE_FRACTION = 0.2;

const args = process.argv.slice(2);
const FULL = args.includes('--full');
const LIMIT = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : Infinity;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TIMEOUT_MS = 30_000;
const ATTEMPTS = 4;
const MAX_RETRY_AFTER_MS = 120_000;

// Retry-After is delta-seconds or an HTTP date.
function retryAfterMs(res) {
  const h = res?.headers.get('retry-after');
  if (!h) return null;
  const ms = /^\d+$/.test(h.trim()) ? Number(h) * 1000 : Date.parse(h) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : null;
}

// One fetch path for everything: per-attempt timeout, retries with
// exponential backoff on network errors, timeouts, 408/425/429 and 5xx
// (honouring Retry-After). `pass` lists statuses returned to the caller as-is
// (body null) instead of being treated as errors; other 4xx fail immediately.
async function request(url, { as = 'json', pass = [] } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    let err;
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (pass.includes(res.status)) {
        await res.body?.cancel();
        return { status: res.status, headers: res.headers, body: null };
      }
      if (res.ok) return { status: res.status, headers: res.headers, body: as === 'json' ? await res.json() : await res.text() };
      await res.body?.cancel();
      err = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && ![408, 425, 429].includes(res.status)) throw Object.assign(err, { fatal: true });
    } catch (e) {
      if (e.fatal) throw new Error(`${url}: ${e.message}`);
      err = e;
      res = undefined;
    }
    if (attempt >= ATTEMPTS) throw new Error(`${url}: ${err.message} (after ${attempt} attempts)`);
    const wait = retryAfterMs(res) ?? 1500 * 2 ** (attempt - 1) + Math.random() * 500;
    console.warn(`  retry ${attempt}/${ATTEMPTS - 1} in ${Math.round(wait / 1000)}s: ${url}: ${err.message}`);
    await sleep(wait);
  }
}

// Detail page HTML, or null on 404.
async function fetchPage(url) {
  const res = await request(url, { as: 'text', pass: [404] });
  return res.status === 404 ? null : res.body;
}

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function fetchAllPages(base) {
  const items = [];
  for (let page = 1; ; page++) {
    const url = `${base}${base.includes('?') ? '&' : '?'}per_page=100&page=${page}`;
    const res = await request(url, { pass: [400] });
    if (res.status === 400) {
      // WP answers 400 (rest_post_invalid_page_number) past the last page; on
      // page 1 it is a real error and must not read as an empty index.
      if (page === 1) throw new Error(`${url}: HTTP 400`);
      break;
    }
    if (!Array.isArray(res.body)) throw new Error(`${url}: expected a JSON array`);
    items.push(...res.body);
    const totalPages = Number(res.headers.get('x-wp-totalpages') || 1);
    if (page >= totalPages) break;
    await sleep(250);
  }
  return items;
}

// --full prunes stored items absent from the index. Refuse (throw before
// anything is written) when that would drop an implausible share of the store.
function assertPlausiblePrune(kind, storedIds, liveIds) {
  const toPrune = storedIds.filter((id) => !liveIds.has(id)).length;
  const stored = storedIds.length;
  if ((liveIds.size === 0 && stored > 0) || (toPrune > 10 && toPrune > MAX_PRUNE_FRACTION * stored)) {
    throw new Error(`${kind}: index has ${liveIds.size} items but ${toPrune} of ${stored} stored would be pruned; ` +
      'refusing (index likely incomplete); nothing pruned or overwritten.');
  }
}

async function syncTerms() {
  const prev = await loadJson(TERMS_FILE, {});
  const terms = {};
  for (const tax of TAXONOMIES) {
    const list = await fetchAllPages(`${API}/${tax}?_fields=id,name,slug`);
    assertPlausiblePrune(`terms/${tax}`, Object.keys(prev[tax] ?? {}), new Set(list.map((t) => String(t.id))));
    terms[tax] = Object.fromEntries(list.map((t) => [t.id, { name: decodeEntities(t.name), slug: t.slug }]));
  }
  await writeFile(TERMS_FILE, JSON.stringify(terms, null, 1));
  console.log(`terms: ${TAXONOMIES.map((t) => `${t}=${Object.keys(terms[t]).length}`).join(' ')}`);
}

// Some events are announced only as news posts ("When: ... Where: ...").
// Post content comes straight from the REST index — no page scraping.
const NEWS_FILE = new URL('news-events.json', DATA_DIR);
const POSTS_SINCE = '2025-07-01T00:00:00';

async function syncNews(state) {
  const news = await loadJson(NEWS_FILE, {});
  const fields = '_fields=id,slug,link,modified,date,title,content,region,group,employer,chapter';
  let url = `${API}/posts?${fields}`;
  if (!FULL && state.lastModifiedPosts) {
    const after = new Date(new Date(state.lastModifiedPosts + 'Z').getTime() - 3600_000)
      .toISOString().replace(/\.\d+Z$/, '');
    url += `&modified_after=${after}`;
  } else {
    url += `&after=${POSTS_SINCE}`;
  }
  const index = await fetchAllPages(url);
  const liveIds = new Set(index.map((p) => String(p.id)));
  if (FULL) assertPlausiblePrune('news', Object.keys(news), liveIds);
  let found = 0;
  for (const p of index) {
    const text = cheerio.load(p.content?.rendered ?? '')('body').text().replace(/\s+/g, ' ').trim();
    // A news post must state a time: a bare date in a news post is too often
    // not an event (deadlines, anniversaries, recaps).
    const prose = parseProseEvent(text, { published: p.date, requireTime: true });
    if (!prose || prose.startDate < p.date?.slice(0, 10)) {
      delete news[p.id]; // announcement edited away, or date precedes publication (misparse)
      continue;
    }
    news[p.id] = {
      id: p.id,
      slug: p.slug,
      link: p.link,
      title: decodeEntities(p.title?.rendered),
      published: p.date,
      modified: p.modified,
      taxonomies: Object.fromEntries(TAXONOMIES.map((t) => [t, p[t] ?? []])),
      ...prose,
      description: text.slice(0, 1500),
      source: 'news',
      scrapedAt: new Date().toISOString(),
    };
    found++;
  }
  if (FULL) {
    for (const id of Object.keys(news)) if (!liveIds.has(id)) delete news[id];
  }
  await writeFile(NEWS_FILE, JSON.stringify(news, null, 1));
  const allMod = index.map((p) => p.modified).sort();
  state.lastModifiedPosts = allMod.at(-1) ?? state.lastModifiedPosts;
  console.log(`news: ${index.length} posts checked, ${found} with event announcements, ${Object.keys(news).length} stored`);
}

const isUpcoming = (e, today) => Boolean(e.startDate) && (e.endDate ?? e.startDate) >= today;

// Missing (404) pages: retried on every run during the grace period after the
// first 404; after that the retry interval grows with how long the page has
// been missing (a quarter of that age, 1-90 days), and main() caps how many
// of those older retries one run makes.
function missingRetryDue(prev, now) {
  const missingDays = (now - Date.parse(prev.missingSince ?? prev.scrapedAt)) / DAY_MS;
  if (missingDays < MISSING_GRACE_DAYS) return 'grace';
  const intervalDays = Math.min(Math.max(missingDays / 4, 1), 90);
  return now - Date.parse(prev.scrapedAt) >= intervalDays * DAY_MS ? 'backlog' : null;
}

async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  const events = await loadJson(EVENTS_FILE, {});
  const state = await loadJson(STATE_FILE, {});

  // Event index first: a --full sweep checks it against the store before
  // anything in data/ is written.
  const fields = '_fields=id,slug,link,modified,date,title,region,group,employer,chapter';
  let indexUrl = `${API}/event?${fields}&orderby=modified&order=desc`;
  if (!FULL && state.lastModified) {
    // Small overlap so a run that dies mid-write can't skip events.
    const after = new Date(new Date(state.lastModified + 'Z').getTime() - 3600_000)
      .toISOString().replace(/\.\d+Z$/, '');
    indexUrl += `&modified_after=${after}`;
  }
  const index = await fetchAllPages(indexUrl);
  console.log(`index: ${index.length} events ${FULL || !state.lastModified ? '(full sweep)' : `(modified since ${state.lastModified})`}`);
  const liveIds = new Set(index.map((e) => String(e.id)));
  if (FULL) assertPlausiblePrune('events', Object.keys(events), liveIds);

  await syncNews(state);
  await syncTerms();

  if (FULL) {
    for (const id of Object.keys(events)) {
      if (!liveIds.has(id)) {
        delete events[id];
        console.log(`pruned deleted event ${id}`);
      }
    }
  }

  // Queue entries carry the REST index fields; stored events re-checked
  // without appearing in an incremental index reuse their stored metadata.
  const fromIndex = (e) => ({
    id: e.id, slug: e.slug, link: e.link, title: decodeEntities(e.title?.rendered),
    published: e.date, modified: e.modified,
    taxonomies: Object.fromEntries(TAXONOMIES.map((t) => [t, e[t] ?? []])),
  });
  const fromStored = (p) => ({
    id: p.id, slug: p.slug, link: p.link, title: p.title,
    published: p.published, modified: p.modified, taxonomies: p.taxonomies,
  });
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const indexById = new Map(index.map((e) => [String(e.id), e]));
  const changed = [];
  const stale = [];
  const missingGrace = [];
  const missingBacklog = [];
  for (const e of index) {
    const prev = events[e.id];
    if (!prev || prev.modified !== e.modified || !prev.scrapedAt) changed.push(fromIndex(e));
  }
  const changedIds = new Set(changed.map((e) => String(e.id)));
  for (const [id, prev] of Object.entries(events)) {
    if (changedIds.has(id) || !prev.scrapedAt) continue;
    const item = indexById.has(id) ? fromIndex(indexById.get(id)) : fromStored(prev);
    if (prev.missing) {
      const due = missingRetryDue(prev, now);
      if (due === 'grace') missingGrace.push(item);
      else if (due === 'backlog') missingBacklog.push({ item, last: prev.scrapedAt });
    } else if (isUpcoming(withProseFallback(prev), today) && now - Date.parse(prev.scrapedAt) > RESCRAPE_UPCOMING_DAYS * DAY_MS) {
      // (withProseFallback: a stored undated event whose stored text the
      // current prose parser can date counts as upcoming too.)
      stale.push(item);
    }
  }
  const backlogCap = FULL ? MISSING_FULL_RETRY_CAP : MISSING_INCREMENTAL_RETRY_CAP;
  const backlog = missingBacklog.sort((a, b) => a.last.localeCompare(b.last)).slice(0, backlogCap).map((x) => x.item);
  const queue = [...changed, ...stale, ...missingGrace, ...backlog].slice(0, LIMIT);
  console.log(`detail pages to fetch: ${queue.length} (new/modified ${changed.length}, upcoming re-check ${stale.length}, ` +
    `missing retry ${missingGrace.length} recent + ${backlog.length}/${missingBacklog.length} due older)`);

  let done = 0;
  let recovered = 0;
  const failed = [];
  for (const e of queue) {
    const prev = events[e.id];
    let html;
    try {
      html = await fetchPage(e.link);
    } catch (err) {
      // Keep the previous record (still due, so retried next run) and go on.
      console.warn(`  failed: ${err.message}`);
      failed.push(e);
      await sleep(DELAY_MS);
      continue;
    }
    const detail = html ? parseEventPage(html, { title: e.title, published: e.published }) : {};
    const scrapedAt = new Date().toISOString();
    events[e.id] = { ...e, ...detail, scrapedAt };
    if (html === null) {
      events[e.id].missing = true;
      events[e.id].missingSince = prev?.missing ? (prev.missingSince ?? prev.scrapedAt) : scrapedAt;
    } else if (prev?.missing) {
      recovered++;
    }
    done++;
    if (done % 25 === 0 || done === queue.length) {
      await writeFile(EVENTS_FILE, JSON.stringify(events, null, 1));
      console.log(`  ${done}/${queue.length} (last: ${e.slug})`);
    }
    await sleep(DELAY_MS);
  }
  if (failed.length && failed.length === queue.length) {
    throw new Error(`all ${failed.length} detail fetches failed; pipsc.ca likely down`);
  }

  const allModified = Object.values(events).map((e) => e.modified).sort();
  let lastModified = allModified.at(-1) ?? state.lastModified;
  // A new/modified page that failed to fetch must stay inside the next run's
  // modified_after window.
  const failedChanged = failed.filter((e) => changedIds.has(String(e.id))).map((e) => e.modified).sort();
  if (failedChanged.length && failedChanged[0] < lastModified) lastModified = failedChanged[0];
  const newState = { ...state, lastModified, lastRun: new Date().toISOString() };
  await writeFile(EVENTS_FILE, JSON.stringify(events, null, 1));
  await writeFile(STATE_FILE, JSON.stringify(newState, null, 1));

  const noDate = Object.values(events).filter((e) => e.scrapedAt && !withProseFallback(e).startDate && !e.missing).length;
  const missing = Object.values(events).filter((e) => e.missing).length;
  console.log(`fetched ${done} pages (${recovered} previously missing now found, ${failed.length} failed); ` +
    `total stored: ${Object.keys(events).length}; missing: ${missing}; scraped without parseable date: ${noDate}`);
}

await main();
