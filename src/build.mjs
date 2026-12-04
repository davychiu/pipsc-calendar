#!/usr/bin/env node
// Build the static site from data/: site/events.json + site/feeds/*.ics
//
//   node src/build.mjs
//
// Time semantics for structured event times (the "date | time (TZ)" line
// scraped from each event page):
//   - Until 2026-08-19, pipsc.ca displayed raw UTC clock times labeled with
//     the event's local timezone. Pages scraped before STRUCTURED_LOCAL_SINCE
//     carry that UTC text, so we read their date+time as UTC.
//   - From 2026-08-20 the site displays genuine local wall-clock times in the
//     labeled zone. Pages scraped since then are converted from the label's
//     IANA zone (TZ_MAP) to UTC, DST-aware.
// Either way we emit UTC (startUTC/endUTC) for ICS and sorting, plus the
// event-local wall clock (startWall/endWall) that the frontend displays as-is,
// so the page shows exactly pipsc.ca's local time without converting through
// the browser's (possibly different) tz database. Sync re-scrapes upcoming
// events weekly, so stored pre-cutoff text for upcoming events is replaced by
// local text over time. The scraped display string is kept in data/ as `raw`.
//
// UTC conversions use Node's bundled ICU tz data (process.versions.tz). Zone
// rules change (e.g. tzdata 2026e: Manitoba stays on UTC-5 from 2026-10-31),
// so a stale Node puts ICS times for affected zones off by the rule change;
// we warn when the system tzdata is newer.

import { readFile, writeFile, mkdir, rm, copyFile } from 'node:fs/promises';
import { TZ_MAP, withProseFallback } from './parse-event.mjs';
import { zonedToUTC, utcToZonedWall } from './zoned-time.mjs';

const DATA_DIR = new URL('../data/', import.meta.url);
const SITE_DIR = new URL('../site/', import.meta.url);
const FEEDS_DIR = new URL('feeds/', SITE_DIR);

// pipsc.ca switched from UTC to local display between our scrapes at
// 2026-08-19T05:47Z (last UTC text) and 2026-08-20T05:46Z (first local text);
// start-hour distribution by scrapedAt flips from a 13:00 peak to 09:00.
const STRUCTURED_LOCAL_SINCE = '2026-08-20T00:00:00Z';

{
  const sysTz = (await readFile('/usr/share/zoneinfo/tzdata.zi', 'utf8').catch(() => '')).match(/^# version (\w+)/)?.[1];
  if (sysTz && process.versions.tz && sysTz > process.versions.tz) {
    console.warn(`warning: Node's tz data (${process.versions.tz}) is older than the system's (${sysTz}); ` +
      'UTC times for zones whose rules changed in between may be off. Use a Node release with newer tz data.');
  }
}

// withProseFallback: stored events with no date whose stored description/title
// the current prose parser can date (they'd only be re-parsed on re-scrape).
const events = Object.values(JSON.parse(await readFile(new URL('events.json', DATA_DIR), 'utf8'))).map(withProseFallback);
const news = Object.values(JSON.parse(await readFile(new URL('news-events.json', DATA_DIR), 'utf8').catch(() => '{}')));
const terms = JSON.parse(await readFile(new URL('terms.json', DATA_DIR), 'utf8'));
const state = JSON.parse(await readFile(new URL('state.json', DATA_DIR), 'utf8'));

// The same event can exist as an `event` post and a news announcement; keep
// the event version.
const dedupeKey = (e) => `${(e.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${e.startDate}`;
const eventKeys = new Set(events.filter((e) => e.startDate).map(dedupeKey));
const allSources = [...events, ...news.filter((n) => !eventKeys.has(dedupeKey(n)))];

const termNames = (tax, ids) => (ids ?? []).map((id) => terms[tax]?.[id]?.name).filter(Boolean);

const today = new Date().toISOString().slice(0, 10);
const cutoffPast = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10);

const enriched = allSources
  .filter((e) => e.startDate && !e.missing)
  .map((e) => {
    // Structured times are UTC text if scraped before the cutoff, local text
    // after. Prose times (localTimes) are wall-clock as written (startLocal);
    // they also get UTC instants when a zone was named ("6:30 PM PT"), read
    // as the label's regional zone, so "PDT" in December means Pacific time.
    const structured = e.startTime && !e.localTimes;
    const tz = TZ_MAP[e.tzLabel] ?? (structured ? 'America/Toronto' : null);
    const zonedProse = e.localTimes && e.startTime && tz;
    const utcText = structured && (!e.scrapedAt || e.scrapedAt < STRUCTURED_LOCAL_SINCE);
    const toUTC = (date, time) => (utcText ? `${date}T${time}:00Z` : zonedToUTC(date, time, tz));
    const startUTC = structured || zonedProse ? toUTC(e.startDate, e.startTime) : null;
    let endUTC = (structured || zonedProse) && e.endTime ? toUTC(e.endDate ?? e.startDate, e.endTime) : null;
    // An end at or before the start (e.g. "12:00 PM - 10:00 AM" on one day)
    // is a data-entry error; we can't tell which half is wrong, so keep the
    // start (what attendees need) and treat the event as open-ended.
    if (startUTC && endUTC && endUTC <= startUTC) endUTC = null;
    const toWall = (date, time, utc) => (utcText ? utcToZonedWall(utc, tz) : `${date}T${time}`);
    const startWall = startUTC ? toWall(e.startDate, e.startTime, startUTC) : null;
    const endWall = endUTC ? toWall(e.endDate ?? e.startDate, e.endTime, endUTC) : null;
    return {
      id: `${e.source === 'news' ? 'news-' : ''}${e.id}`,
      title: e.title,
      link: e.link,
      frLink: e.frLink ?? null,
      startDate: e.startDate,
      endDate: e.endDate ?? e.startDate,
      startUTC,
      endUTC,
      startWall,
      endWall,
      startLocal: e.localTimes && e.startTime ? `${e.startDate}T${e.startTime}` : null,
      endLocal: e.localTimes && e.endTime ? `${e.endDate ?? e.startDate}T${e.endTime}` : null,
      tz,
      tzLabel: e.tzLabel ?? null,
      location: e.location ?? [],
      region: termNames('region', e.taxonomies?.region),
      group: termNames('group', e.taxonomies?.group),
      employer: termNames('employer', e.taxonomies?.employer),
      chapter: termNames('chapter', e.taxonomies?.chapter),
    };
  })
  .sort((a, b) => a.startDate.localeCompare(b.startDate) || (a.startUTC ?? '').localeCompare(b.startUTC ?? ''));

// Start from an empty feeds/ so feeds we no longer generate don't linger.
await rm(FEEDS_DIR, { recursive: true, force: true });
await mkdir(FEEDS_DIR, { recursive: true });
const frontendEvents = enriched.filter((e) => e.endDate >= cutoffPast);
await writeFile(new URL('events.json', SITE_DIR), JSON.stringify({
  generated: state.lastRun,
  totalStored: events.length,
  events: frontendEvents,
}));

// ---- ICS ----

const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

function fold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 73) return line;
  const out = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + 73, bytes.length);
    while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--; // don't split UTF-8
    out.push((start ? ' ' : '') + bytes.subarray(start, end).toString('utf8'));
    start = end;
  }
  return out.join('\r\n');
}

const icsUTC = (iso) => iso.replace(/[-:]/g, '').replace(/\.\d+Z?$/, '').replace(/Z?$/, 'Z');

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Timed events with no usable end ("6:30 PM - (CT)", or an end before the
// start) get this duration in ICS; without DTEND they'd be zero-length.
const DEFAULT_DURATION_MS = 3600_000;
// 'YYYY-MM-DDTHH:MM[:SS][Z]' + ms, keeping the same (UTC or floating) frame.
const plusMs = (iso, ms) => new Date(new Date(iso.replace(/Z?$/, 'Z')).getTime() + ms).toISOString();

function vevent(e, dtstamp) {
  const lines = ['BEGIN:VEVENT', `UID:pipsc-event-${e.id}@davychiu.github.io`, `DTSTAMP:${dtstamp}`];
  if (e.startUTC) {
    lines.push(`DTSTART:${icsUTC(e.startUTC)}`);
    lines.push(`DTEND:${icsUTC(e.endUTC ?? plusMs(e.startUTC, DEFAULT_DURATION_MS))}`);
  } else if (e.startLocal) {
    // Prose-sourced wall-clock time with no zone named (zoned prose times
    // have startUTC); emit floating so clients show it as written.
    const flat = (s) => s.slice(0, 16).replace(/[-:]/g, '') + '00';
    lines.push(`DTSTART:${flat(e.startLocal)}`);
    const end = e.endLocal && e.endLocal > e.startLocal ? e.endLocal : plusMs(e.startLocal, DEFAULT_DURATION_MS);
    lines.push(`DTEND:${flat(end)}`);
  } else {
    lines.push(`DTSTART;VALUE=DATE:${e.startDate.replaceAll('-', '')}`);
    lines.push(`DTEND;VALUE=DATE:${addDays(e.endDate, 1).replaceAll('-', '')}`);
  }
  lines.push(fold(`SUMMARY:${esc(e.title)}`));
  if (e.location.length) lines.push(fold(`LOCATION:${esc(e.location.join(', '))}`));
  const descParts = [
    e.region.length ? `Region: ${e.region.join(', ')}` : '',
    e.group.length ? `Group: ${e.group.join(', ')}` : '',
    e.link,
  ].filter(Boolean);
  lines.push(fold(`DESCRIPTION:${esc(descParts.join('\n'))}`));
  lines.push(fold(`URL:${e.link}`));
  lines.push('END:VEVENT');
  return lines;
}

const EMPTY_CAL_FILLER = [
  'BEGIN:VTIMEZONE', 'TZID:UTC',
  'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0000', 'END:STANDARD',
  'END:VTIMEZONE',
];

function calendar(name, evs, dtstamp) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//pipsc-better-calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    fold(`X-WR-CALNAME:${esc(name)}`),
    'X-PUBLISHED-TTL:PT12H',
    // RFC 5545 requires at least one component; an unused UTC VTIMEZONE keeps
    // a feed with no upcoming events valid for strict parsers.
    ...(evs.length ? [] : EMPTY_CAL_FILLER),
    ...evs.flatMap((e) => vevent(e, dtstamp)),
    'END:VCALENDAR',
  ];
  return lines.join('\r\n') + '\r\n';
}

const dtstamp = icsUTC(state.lastRun ?? new Date().toISOString());
const upcoming = enriched.filter((e) => e.endDate >= today);

await writeFile(new URL('pipsc-events.ics', FEEDS_DIR), calendar('PIPSC Events', upcoming, dtstamp));

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// A feed for every region that has any stored (non-missing) event, so a
// subscribed URL keeps resolving — as an empty calendar — while the region has
// nothing upcoming. Keyed by slug: distinct terms can share a name.
const regionFeedsBySlug = new Map();
const regionFeed = (region) => {
  const slug = `region-${slugify(region)}`;
  if (!regionFeedsBySlug.has(slug)) regionFeedsBySlug.set(slug, { region, slug, events: [] });
  return regionFeedsBySlug.get(slug);
};
for (const e of allSources) if (!e.missing) for (const r of termNames('region', e.taxonomies?.region)) regionFeed(r);
for (const e of upcoming) for (const r of new Set(e.region)) {
  const f = regionFeed(r);
  if (!f.events.includes(e)) f.events.push(e);
}
// Feed URLs published by earlier builds that must keep working.
//   alias slug -> canonical slug (written with identical content)
const FEED_ALIASES = {
  // Pre-July 2026 builds didn't decode "&amp;" in term names.
  'region-british-columbia-amp-yukon-region': 'region-british-columbia-yukon-region',
};
const regionFeeds = [];
for (const { region, slug, events: evs } of regionFeedsBySlug.values()) {
  await writeFile(new URL(`${slug}.ics`, FEEDS_DIR), calendar(`PIPSC Events — ${region}`, evs, dtstamp));
  // Only regions with something upcoming are offered in the subscribe list.
  if (evs.length) regionFeeds.push({ region, file: `feeds/${slug}.ics`, count: evs.length });
}
for (const [alias, canonical] of Object.entries(FEED_ALIASES)) {
  if (regionFeedsBySlug.has(canonical)) await copyFile(new URL(`${canonical}.ics`, FEEDS_DIR), new URL(`${alias}.ics`, FEEDS_DIR));
  else console.warn(`feed alias ${alias}: canonical feed ${canonical} not generated`);
}
await writeFile(new URL('feeds.json', SITE_DIR), JSON.stringify({ all: 'feeds/pipsc-events.ics', regions: regionFeeds }, null, 1));

console.log(`site: ${frontendEvents.length} events in events.json; ICS: ${upcoming.length} upcoming, ${regionFeedsBySlug.size} region feeds (${regionFeeds.length} listed), ${Object.keys(FEED_ALIASES).length} alias`);
