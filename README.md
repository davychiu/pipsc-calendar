# PIPSC Better Calendar

An unofficial, usable calendar for [PIPSC](https://pipsc.ca) events. The official
site lists events sorted by *publish* date across hundreds of pages with no
filters; this mirror sorts by *event* date and adds search, region/group
filters, a month view, and iCalendar feeds you can subscribe to.

**Not affiliated with or endorsed by PIPSC.** Data is mirrored from public
pages on pipsc.ca for member convenience.

## How it works

```
pipsc.ca WP REST API ──┐
                       ├── src/sync.mjs ──> data/*.json ── src/build.mjs ──> site/
pipsc.ca event pages ──┘                                    (events.json, feeds/*.ics,
                                                             static frontend)
```

- **`src/sync.mjs`** — pulls the event index from the public WordPress REST API
  (`/wp-json/wp/v2/event`, which exposes titles, links, and region/group/
  employer/chapter taxonomies), then fetches only new or modified event pages
  and scrapes the date/time/location block the API doesn't expose; upcoming
  events are also re-scraped weekly and missing (404) pages retried. It also
  mines news posts for event announcements ("When:"/"Date:"/"Time:" lines,
  English or French), since some events — branch socials, dine-outs, AGMs —
  are published only as news and never appear on the official events page;
  prose times are kept as wall-clock values. Incremental by default via `modified_after`; `--full`
  re-sweeps the whole index and prunes deleted events. Detail fetches are
  serialized with a 700 ms delay.
- **`src/build.mjs`** — writes the frontend payload (`site/events.json`) and
  iCalendar feeds (`site/feeds/*.ics`): one for all upcoming events plus one
  per region (every region that has ever had an event, so subscribed URLs
  keep working when a region has nothing upcoming). These outputs are
  generated in CI and not committed.
- **`site/`** — zero-dependency static frontend (list + month views).
- **`.github/workflows/sync.yml`** — syncs twice daily, commits data, deploys
  to GitHub Pages. Monthly full sweep on the 1st.

## Times and timezones

Until 2026-08-19, pipsc.ca displayed raw **UTC clock times labeled with the
event's local timezone** (e.g. an Edmonton AGM shown as "11:00 PM (MT)" that
actually ran at 5:00 PM MT). From 2026-08-20 it shows genuine local times.
`src/build.mjs` therefore reads a scraped time as UTC if the page was scraped
before that cutoff (`scrapedAt`), and otherwise converts the local time in the
labeled zone to UTC. Sync re-scrapes upcoming events weekly, so their stored
text converges on the new local display. The original display string is
preserved in `data/events.json` under `raw`.

Event pages without that block, and news posts, are dated from their prose
(`parseProseEvent`: "When:"/"Date:"/"Time:"/"Heure :" lines, else a dated
title). Prose times are wall-clock times as written: the site shows them
as-is, and feeds give them as UTC when a zone was named ("6:30 PM PT"; PST/PDT
etc. are read as the regional zone, whatever the season) or as floating local
times when not. `build.mjs` also re-parses stored undated events, so parser
improvements apply without re-scraping.

## Usage

```sh
npm ci
node src/sync.mjs --full     # first run: backfill (~1-2 h, polite rate limit)
node src/sync.mjs            # afterwards: incremental
node src/build.mjs           # generate site/
npx http-server site         # or any static file server
```

## Subscribe

Once deployed, feeds live at `feeds/pipsc-events.ics` (all events) and
`feeds/region-<slug>.ics` (per region). Add the URL in Google Calendar via
"Other calendars → From URL", or in Outlook/Apple Calendar via
"Subscribe to calendar".
