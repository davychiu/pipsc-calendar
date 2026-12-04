import * as cheerio from 'cheerio';

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

// Site displays zone as a bare label; map to IANA for ICS TZID use.
export const TZ_MAP = {
  PT: 'America/Vancouver',
  MT: 'America/Edmonton',
  CT: 'America/Winnipeg',
  // pipsc.ca uses "CST" only for Saskatchewan events (Regina, Saskatoon,
  // Prince Albert), including in summer: Saskatchewan has no DST.
  CST: 'America/Regina',
  ET: 'America/Toronto',
  AT: 'America/Halifax',
  NT: 'America/St_Johns',
  NST: 'America/St_Johns',
  PST: 'America/Vancouver', PDT: 'America/Vancouver',
  MST: 'America/Edmonton', MDT: 'America/Edmonton',
  CDT: 'America/Winnipeg',
  EST: 'America/Toronto', EDT: 'America/Toronto',
  AST: 'America/Halifax', ADT: 'America/Halifax',
  UTC: 'UTC', GMT: 'UTC',
};

function parseLongDate(s) {
  const m = s.trim().match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
}

function parseClock(s) {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})\s*([AP])\.?M\.?$/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === 'P') h += 12;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

// "June 4, 2027  - June 4, 2027 | 3:00 PM - 6:00 PM (MT)"
// Variants seen/anticipated: single date, no time part, no tz label.
export function parseDateLine(line) {
  const out = { startDate: null, endDate: null, startTime: null, endTime: null, tzLabel: null, raw: line.trim() };
  if (!line) return out;
  const [datePart, timePart] = line.split('|').map((s) => s?.trim());

  if (datePart) {
    const dates = datePart.split(/\s+-\s+|\s+–\s+/).map((s) => parseLongDate(s)).filter(Boolean);
    out.startDate = dates[0] ?? null;
    out.endDate = dates[1] ?? dates[0] ?? null;
  }
  if (timePart) {
    const tz = timePart.match(/\(([^)]+)\)\s*$/);
    if (tz) out.tzLabel = tz[1].trim();
    const clocks = timePart.replace(/\([^)]*\)\s*$/, '').split(/\s+-\s+|\s+–\s+/).map((s) => parseClock(s)).filter(Boolean);
    out.startTime = clocks[0] ?? null;
    out.endTime = clocks[1] ?? null;
  }
  return out;
}

// Fallback for content whose date lives only in prose. Tiers, first hit wins:
//  1. "When:" followed within 200 chars by "Month D, YYYY" and a time (the
//     original rule, unchanged so already-stored events parse identically):
//       "When: Friday, July 31, 2026, at 6:00 PM Where: Tony's..., Whitehorse, YT Cost: ..."
//       "When: Wednesday, May 27, 2026 – 5:30 to 9:00pm"
//       "When: May 27 2026, at 12:00 PM PT Where: 401 Burrard St."
//  2. A date label ("Date:", "DATE :", "When:", "Quand :") directly followed by
//     a date, English or French, year optional (see resolveDate); the time is
//     the one right after the date, else the first "Time:"/"Heure :"/"When:"
//     (or any "Label:") value after it that starts with a time:
//       "DATE: Thursday, May 21st 2026 TIME: 18:00-20:30 LOCATION: Online"
//       "When: Tuesday 25 Aug, 5:00-6:30pm Where: ..."
//       "Date : jeudi 10 décembre 2026 Heure : 17 h à 19 h"
//  3. Event pages only (opts.title): exactly one date, with its year, in the
//     title (it also overrules a different tier-2 date). Time from right after
//     the same date in the text, else a time label, else the Quebec "5 à 7"
//     idiom (17:00-19:00).
//  4. Event pages only: the first unlabelled date with a year that is directly
//     followed by a time ("on June 2, 2026, at 5 PM"), unless it reads as a
//     deadline ("RSVP by June 5, 2026 at noon").
// Tiers 2-3 may yield a date with no time (all-day) unless opts.requireTime.
// A missing date beats a wrong one: a date must name a month; a weekday
// written with it must match; a yearless date needs opts.published and
// resolves to its next occurrence (see resolveDate); "May 20-23" style
// ranges are rejected rather than read as one day.
// Prose times are local wall-clock times as written, so results carry
// localTimes: true; build.mjs anchors them to a zone only if one was named.
const TZ_TOKEN = /\b(PT|MT|CT|ET|AT|NT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|AST|ADT|NST|NDT)\b/;

function to24h(hourStr, minStr, meridiem) {
  let h = Number(hourStr);
  if (meridiem) {
    if (h >= 13 && h <= 23 && /^p/i.test(meridiem)) return to24h(hourStr, minStr); // "13:30 PM"
    if (h < 1 || h > 12) return null;
    h %= 12;
    if (/^p/i.test(meridiem)) h += 12;
  }
  if (h > 23 || Number(minStr ?? 0) > 59) return null;
  return `${String(h).padStart(2, '0')}:${minStr ?? '00'}`;
}

const DAY_MS = 86400_000;
const PROSE_MONTHS = {
  ...MONTHS,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  janvier: 1, février: 2, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7,
  août: 8, aout: 8, septembre: 9, octobre: 10, novembre: 11, décembre: 12, decembre: 12,
};
const WEEKDAYS = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tues: 2, tue: 2, wednesday: 3, wed: 3,
  thursday: 4, thurs: 4, thur: 4, thu: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
  dimanche: 0, lundi: 1, mardi: 2, mercredi: 3, jeudi: 4, vendredi: 5, samedi: 6,
};
const alt = (o) => Object.keys(o).sort((a, b) => b.length - a.length).join('|');
const WD = String.raw`(?:\b(${alt(WEEKDAYS)})\b\.?,?\s+)?`;
const MON = String.raw`\b(${alt(PROSE_MONTHS)})(?![A-Za-zÀ-ÿ])\.?`;
const YEAR = String.raw`(20\d\d)(?!\d)`;
// "Tuesday, May 26, 2026" / "May 21st 2026" / "December 4 , 2026" / "June 21"
// and "Jun 7/25" (two-digit year)
const MONTH_FIRST = new RegExp(String.raw`${WD}${MON}\s+(\d{1,2})(?:st|nd|rd|th)?(?!\d)(?:\s*,?\s*${YEAR}|\s*\/\s*(\d{2})(?![\d/]))?`, 'gi');
// "Tuesday 25 Aug" / "jeudi 10 décembre 2026" / "le 1er octobre 2026"
const DAY_FIRST = new RegExp(String.raw`${WD}(?:le\s+)?(?<![\d:])(\d{1,2})(?:er|e|st|nd|rd|th)?\s+(?:de\s+)?${MON}(?:,?\s+${YEAR})?`, 'gi');

function findDates(text) {
  const found = [];
  for (const m of text.matchAll(MONTH_FIRST)) found.push({ index: m.index, end: m.index + m[0].length, wd: m[1], mon: m[2], d: m[3], y: m[4] ?? (m[5] && `20${m[5]}`), yy: Boolean(m[5]) });
  for (const m of text.matchAll(DAY_FIRST)) found.push({ index: m.index, end: m.index + m[0].length, wd: m[1], d: m[2], mon: m[3], y: m[4] });
  found.sort((a, b) => a.index - b.index || b.end - a.end);
  const out = [];
  for (const f of found) {
    if (out.length && f.index < out.at(-1).end) continue; // overlaps an earlier match
    const rest = text.slice(f.end, f.end + 30);
    // "May 20-23" / "June 4 to June 6": a range, not one day
    f.range = new RegExp(String.raw`^\s*(?:[-–—]|to|au|and|&|et)\s*(?:\d{1,2}(?!\d|\s*(?::|h\b|[ap]\.?m))|${MON})`, 'i').test(rest);
    out.push(f);
  }
  return out;
}

const utcDate = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
};

// A yearless date is the first occurrence on or after the publication date
// (minus YEARLESS_SLACK_DAYS for pages posted just after the fact), and must
// fall within YEARLESS_MAX_DAYS of publication; else it's too ambiguous.
const YEARLESS_SLACK_DAYS = 14;
const YEARLESS_MAX_DAYS = 180;
function resolveDate(f, published) {
  const m = PROSE_MONTHS[f.mon.toLowerCase()];
  const d = Number(f.d);
  if (f.range) return null;
  let dt;
  const pub = Date.parse(`${String(published ?? '').slice(0, 10)}T00:00:00Z`);
  if (f.yy && !(Math.abs(Number(f.y) - new Date(pub).getUTCFullYear()) <= 1)) return null; // "January 10/11": days, not a year
  if (f.y) {
    dt = utcDate(Number(f.y), m, d);
  } else {
    if (!Number.isFinite(pub)) return null;
    const py = new Date(pub).getUTCFullYear();
    dt = [py - 1, py, py + 1].map((y) => utcDate(y, m, d)).find((c) => c && c.getTime() >= pub - YEARLESS_SLACK_DAYS * DAY_MS);
    if (dt && dt.getTime() > pub + YEARLESS_MAX_DAYS * DAY_MS) dt = null;
  }
  if (!dt) return null;
  if (f.wd && dt.getUTCDay() !== WEEKDAYS[f.wd.toLowerCase()]) return null;
  return dt.toISOString().slice(0, 10);
}

const MER = String.raw`(a\.?m\.?|p\.?m\.?)`;
const TIME_PATTERNS = [
  // "Between 9:30 a.m. and 10:30 a.m."
  [new RegExp(String.raw`between\s+(\d{1,2})(?::(\d{2}))?\s*${MER}?\s+and\s+(\d{1,2})(?::(\d{2}))?\s*${MER}`, 'i'), 'mer'],
  // "6:30 PM-8:30 PM", "5:30 to 9:00pm", "12:00 – 1:00 PM AST"
  [new RegExp(String.raw`(\d{1,2})(?::(\d{2}))?\s*${MER}?\s*(?:to|until|[-–—])\s*(\d{1,2})(?::(\d{2}))?\s*${MER}`, 'i'), 'mer'],
  // "5:30 p.m.", "10 a.m."
  [new RegExp(String.raw`(\d{1,2})(?::(\d{2}))?\s*${MER}`, 'i'), 'single'],
  // "17 h à 19 h", "17h30 - 19h", "18:00-20:30", "11:00 – 13H00"
  [/(?<![\d:])(\d{1,2})(?:\s?[:hH]\s?(\d{2})|\s?[hH])\s*(?:to|until|à|au|[-–—])\s*(\d{1,2})(?:\s?[:hH]\s?(\d{2})|\s?[hH])(?![A-Za-zÀ-ÿ\d]|\s*[ap]\.?m)/i, '24'],
  // "17 h", "17h30"
  [/(?<![\d:])(\d{1,2})\s?h(?:\s?(\d{2}))?(?![A-Za-zÀ-ÿ\d])/i, '24'],
  // "18:00", "09:30" (bare h:mm only when it can't be a 12-hour time)
  [/(?<![\d:])(\d{1,2}):(\d{2})(?!\s*[ap]\.?m|\d)/i, '24bare'],
  [/\b(noon|midi)\b/i, 'noon'],
];
const ZONE_WORDS = { eastern: 'ET', pacific: 'PT', mountain: 'MT', central: 'CT', atlantic: 'AT', newfoundland: 'NT' };

// First time in `win` (normalising "12 : 00" to "12:00"); null if none.
function findTime(win) {
  win = win.replace(/(\d{1,2})\s*:\s*(\d{2})(?!\d)/g, '$1:$2')
    .replace(/(?<![\d.])(\d{1,2})[.hH](\d{2})(?=\s*[ap]\.?m)/gi, '$1:$2'); // "6H00PM", "1.00 PM"
  let best = null;
  for (const [re, kind] of TIME_PATTERNS) {
    const m = win.match(re);
    if (!m) continue;
    let startTime = null;
    let endTime = null;
    if (kind === 'mer') {
      startTime = to24h(m[1], m[2], m[3] ?? m[6]); // "5:30 to 9:00pm" inherits pm
      endTime = to24h(m[4], m[5], m[6]);
      if (startTime && endTime && endTime < startTime && !m[3]) startTime = to24h(m[1], m[2], 'am'); // "11:30 to 1:00pm"
    } else if (kind === 'single') {
      startTime = to24h(m[1], m[2], m[3]);
    } else if (kind === '24') {
      startTime = to24h(m[1], m[2]);
      endTime = m[3] ? to24h(m[3], m[4]) : null;
      if (endTime && startTime && endTime <= startTime) continue;
      if (/:/.test(m[0]) && !/h/i.test(m[0]) && !(Number(m[1]) >= 13 || Number(m[3]) >= 13 || /^0/.test(m[1]))) continue;
    } else if (kind === '24bare') {
      if (!(Number(m[1]) >= 13 || /^0\d/.test(m[1]))) continue;
      startTime = to24h(m[1], m[2]);
    } else {
      startTime = '12:00';
    }
    if (!startTime) continue;
    // Earliest match wins; earlier patterns win ties.
    if (!best || m.index < best.index) best = { startTime, endTime, index: m.index, end: m.index + m[0].length, win };
  }
  if (!best) return null;
  const after = best.win.slice(best.end, best.end + 30);
  // "PM ASTLocation:" (labels glued together when <br>s were stripped)
  const tz = after.match(new RegExp(String.raw`^\s*\(?\s*(${TZ_TOKEN.source.slice(3, -3)})(?=\b|[A-Z][a-z])`))?.[1]
    ?? ZONE_WORDS[after.match(/^\s*\(?\s*(eastern|pacific|mountain|central|atlantic|newfoundland)\s+(?:standard\s+|daylight\s+)?time\b/i)?.[1]?.toLowerCase()];
  return { startTime: best.startTime, endTime: best.endTime, tzLabel: tz ?? null, index: best.index };
}

// Quebec "5 à 7" = an after-work 17:00-19:00 get-together.
const CINQ_A_SEPT = /(?<![\d:])5\s*à\s*7(?![\d:h]|\s*(?:ans|years|jours|days|%|\$))/i;

// Field labels "Word:" / "Two words :" (not "12:00").
const LABEL = /(?<![A-Za-zÀ-ÿ])([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ’' ]{0,24}?)\s*:(?!\d)\s*/g;
const TIME_LABEL = /^(?:.*\s)?(?:time|heure|heures|horaire|when|quand)$/i;
const DATE_LABEL = /^(?:.*\s)?(?:date|dates|when|quand)$/i;
const NOT_EVENT_DATE_BEFORE = /\b(?:deadline|limite|rsvp|register|registration|inscri\w*|clos\w*|due|échéance|cut-?off|until|by|before|avant|d'ici|jusqu'au|submit\w*|nominations?)\b[^.]{0,30}$/i;
const NOT_EVENT_DATE = /\b(?:deadline|limite|rsvp|registration|register|inscription|closing|due|échéance|cut-?off|end|fin|nomination)/i;

// A time stated right after `pos` (before the next label), else the first
// label after `pos` whose value starts with a time, preferring time labels.
function timeAfter(text, pos) {
  let near = text.slice(pos, pos + 60);
  // next "Label:", also when glued on ("12:15 PM ETWho:")
  const nextLabel = near.search(/(?:[A-ZÀ-Ý][a-zà-ÿ]+|(?<![A-Za-zÀ-ÿ])[A-ZÀ-Ý]+|(?<![A-Za-zÀ-ÿ])[a-zà-ÿ]+)\s*:(?!\d)/);
  if (nextLabel >= 0) near = near.slice(0, nextLabel);
  const direct = findTime(near);
  if (direct) return direct;
  const zone = text.slice(pos, pos + 250);
  const labels = [...zone.matchAll(LABEL)].filter((l) => !NOT_EVENT_DATE.test(l[1]));
  for (const pass of [(l) => TIME_LABEL.test(l[1].trim()), () => true]) {
    for (const l of labels.filter(pass)) {
      const value = zone.slice(l.index + l[0].length, l.index + l[0].length + 90);
      const t = findTime(value);
      // the value must start with the time ("Starting at 6:00 PM" is fine), and
      // a "When:" that opens with a date is the next event, not a time
      if (t && t.index <= 15 && !(findDates(value)[0]?.index < 15)) return t;
    }
  }
  return null;
}

function labelledLocation(text) {
  const m = text.match(/(?:(?<![A-Za-zÀ-ÿ])(?:[Ww]here|[Ll]ocation|[Ll]ieu|[Pp]lace|[Ee]ndroit|[Vv]enue|[Oo]ù)|WHERE|LOCATION|LIEU|PLACE|VENUE|ENDROIT|OÙ|Where|Location|Lieu|Venue)\s*:\s*/);
  if (!m) return [];
  let loc = text.slice(m.index + m[0].length, m.index + m[0].length + 160);
  const next = loc.search(/\s*(?:(?<![A-Za-zÀ-ÿ])[A-Z][A-Za-zÀ-ÿ’']*|[A-Z][a-z]+)\s*:(?!\d)/);
  if (next >= 0) {
    loc = loc.slice(0, next);
  } else {
    const prov = loc.match(/^(.*,\s*(?:BC|AB|SK|MB|ON|QC|NB|NS|PE|NL|YT|NT|NU)\b,?(?:\s*[A-Z]\d[A-Z]\s*\d[A-Z]\d)?)/);
    if (!prov) return [];
    loc = prov[1];
  }
  loc = loc.replace(/\s+/g, ' ').replace(/[\s.,;:\-–—(\p{Extended_Pictographic}️]+$/u, '').trim();
  // overlong = ran past the venue into prose; better none
  return loc.length >= 3 && loc.length <= 120 ? [loc] : [];
}

// The original 12-hour conversion, kept for tier 1 so stored results don't
// shift: it reads "13:30 PM" as 13:30 and a stray "00 PM" as noon.
function to24hTier1(hourStr, minStr, meridiem) {
  let h = Number(hourStr);
  if (meridiem) {
    h %= 12;
    if (/^p/i.test(meridiem)) h += 12;
  }
  if (h > 23) return null;
  return `${String(h).padStart(2, '0')}:${minStr ?? '00'}`;
}

function parseWhenLine(text) {
  const whenM = text.match(/\bwhen\s*:\s*/i);
  if (!whenM) return null;
  // "6H00PM", "1.00 PM" -> "6:00PM", "1:00 PM"
  const win = text.slice(whenM.index, whenM.index + 200).replace(/(?<![\d.])(\d{1,2})[.hH](\d{2})(?=\s*[ap]\.?m)/gi, '$1:$2');

  const dateM = win.match(/([A-Za-z]+)\s+(\d{1,2})(?:\s*(?:st|nd|rd|th))?,?\s+(\d{4})/);
  if (!dateM) return null;
  const startDate = parseLongDate(`${dateM[1]} ${dateM[2]}, ${dateM[3]}`);
  if (!startDate) return null;

  const timeWin = win.slice(dateM.index + dateM[0].length, dateM.index + dateM[0].length + 90);
  const range = timeWin.match(TIME_PATTERNS[1][0]);
  const single = timeWin.match(TIME_PATTERNS[2][0]);
  let startTime = null;
  let endTime = null;
  if (range) {
    startTime = to24hTier1(range[1], range[2], range[3] ?? range[6]); // "5:30 to 9:00pm" inherits pm
    endTime = to24hTier1(range[4], range[5], range[6]);
    if (startTime && endTime && endTime < startTime && !range[3]) {
      // "11:30 to 1:00pm" — start was am
      startTime = to24hTier1(range[1], range[2], 'am');
    }
  } else if (single) {
    startTime = to24hTier1(single[1], single[2], single[3]);
  }
  if (!startTime) return null;
  const tzM = timeWin.match(TZ_TOKEN);

  let location = [];
  const whereM = text.match(/where\s*:\s*(.{3,160})/is);
  if (whereM) {
    let loc = whereM[1];
    const stop = loc.search(/\b(cost|price|no\s+rsvp|rsvp|when|registration|please|agenda)\b\s*:?/i);
    if (stop > 0) {
      loc = loc.slice(0, stop);
    } else {
      // no section label in range: cut after "..., ON" / "..., BC V6G 2T1"
      const prov = loc.match(/^(.*,\s*(?:BC|AB|SK|MB|ON|QC|NB|NS|PE|NL|YT|NT|NU)\b(?:\s+[A-Z]\d[A-Z]\s*\d[A-Z]\d)?)/);
      if (prov) loc = prov[1];
    }
    loc = loc.replace(/\s+/g, ' ').replace(/[.,;\s]+$/, '').trim();
    if (loc.length >= 3) location = [loc];
  }

  return { startDate, endDate: startDate, startTime, endTime, tzLabel: tzM ? tzM[1] : null, localTimes: true, location };
}

// opts: { title, published, requireTime }. `title` enables tier 3 (event
// pages only: a news post's title date isn't necessarily an event date).
export function parseProseEvent(text, { title, published, requireTime = false } = {}) {
  text ??= '';
  const tier1 = parseWhenLine(text);
  if (tier1) return tier1;

  const result = (startDate, t) => ({
    startDate, endDate: startDate,
    startTime: t?.startTime ?? null, endTime: t?.endTime ?? null, tzLabel: t?.tzLabel ?? null,
    localTimes: true, location: labelledLocation(text),
  });
  const timeOrIdiom = (t) => t ?? (CINQ_A_SEPT.test(`${title ?? ''} ${text}`) ? { startTime: '17:00', endTime: '19:00' } : null);

  // Event pages: one dated title ("... – December 10th, 2026") outranks the
  // body (which may quote last year's AGM). Only with an explicit year: titles
  // like "Prep meeting for July 31" outlive their year, and `published` can be
  // a re-import date years after the event.
  const titleDates = title ? findDates(title) : [];
  const titleDate = titleDates.length === 1 && titleDates[0].y ? resolveDate(titleDates[0], published) : null;

  for (const l of text.matchAll(LABEL)) {
    if (!DATE_LABEL.test(l[1].trim()) || NOT_EVENT_DATE.test(l[1]) || /^\s*limite/i.test(text.slice(l.index + l[0].length))) continue;
    const pos = l.index + l[0].length;
    const f = findDates(text.slice(pos, pos + 80))[0];
    if (!f || f.index > 25) continue;
    const startDate = resolveDate(f, published);
    if (!startDate || (titleDate && startDate !== titleDate)) continue;
    const t = timeOrIdiom(timeAfter(text, pos + f.end));
    if (requireTime && !t) continue;
    return result(startDate, t);
  }

  if (title) {
    const startDate = titleDate;
    if (startDate) {
      // time: right after the same date in the text, else a time label whose
      // value has no date in it, else "5 à 7"
      let t = null;
      for (const f of findDates(text)) {
        if (resolveDate(f, published) !== startDate) continue;
        t = timeAfter(text, f.end);
        if (t) break;
      }
      if (!t) {
        for (const l of text.matchAll(LABEL)) {
          if (!TIME_LABEL.test(l[1].trim())) continue;
          const value = text.slice(l.index + l[0].length, l.index + l[0].length + 90);
          const lt = findTime(value);
          if (lt && lt.index <= 15 && !(findDates(value)[0]?.index < 15)) { t = lt; break; }
        }
      }
      t = timeOrIdiom(t);
      if (!requireTime || t) return result(startDate, t);
    }

    // Tier 4 (event pages): the first unlabelled full date (with year) that is
    // immediately followed by a time and isn't a deadline:
    //   "...General Meeting on June 17, 2026, at 5:15 PM at the Penticton Curling Club"
    for (const f of findDates(text)) {
      if (!f.y || NOT_EVENT_DATE_BEFORE.test(text.slice(Math.max(0, f.index - 40), f.index))) continue;
      const startDate = resolveDate(f, published);
      const m = text.slice(f.end, f.end + 40).match(/^\s*(?:,\s*)?(?:(?:at|from|starting at|de|à|dès)\s+|[-–—]\s*)/i);
      const t = startDate && m ? findTime(text.slice(f.end + m[0].length, f.end + 60)) : null;
      if (t && t.index === 0) return result(startDate, t);
    }
  }
  return null;
}

// Stored events scraped before the prose parser learned a format have no
// startDate; derive one from the stored description/title (the same input
// parseEventPage gives the parser) so they don't wait for a re-scrape.
export function withProseFallback(e) {
  if (e.startDate || e.missing || e.source === 'news' || !e.description) return e;
  const prose = parseProseEvent(e.description, { title: e.title, published: e.published });
  return prose ? { ...e, ...prose, location: e.location?.length ? e.location : prose.location } : e;
}

// opts: { title, published } of the event (enables title-date fallback and
// yearless dates in prose; see parseProseEvent).
export function parseEventPage(html, opts = {}) {
  const $ = cheerio.load(html);
  const head = $('.event-detail-head');

  const dateLine = head.find('.events-detail-left > .text-md').first().text().replace(/\s+/g, ' ').trim();
  const when = parseDateLine(dateLine);

  const locationLines = $('.events-detail-right .location-detail p')
    .map((_, el) => $(el).text().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim())
    .get()
    .filter(Boolean);

  const prose = $('.event-detail-container .prose').first();
  prose.find('script, style, form, .gform_wrapper').remove();
  prose.find('.published-date').remove();
  const description = prose.text().replace(/\s+/g, ' ').trim().slice(0, 1500);

  const links = {};
  $('.event-detail-container .link-box a[href]').each((_, el) => {
    const label = $(el).text().replace(/\s+/g, ' ').trim();
    if (label) links[label] = $(el).attr('href');
  });

  const frLink = $('a.lang-item[data-lang="FR"]').attr('href') || null;

  let result = { ...when, location: locationLines, description, links, frLink };
  if (!result.startDate) {
    const prose = parseProseEvent(description, opts);
    if (prose) result = { ...result, ...prose, location: locationLines.length ? locationLines : prose.location };
  }
  return result;
}
