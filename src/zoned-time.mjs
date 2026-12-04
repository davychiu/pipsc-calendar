// Wall-clock time in an IANA zone -> UTC, using only Intl (no tz database
// dependency). Semantics match Temporal's `disambiguation: 'compatible'`:
//   - ambiguous times (the repeated hour when clocks fall back) resolve to the
//     earlier instant, i.e. the pre-transition (daylight) offset;
//   - nonexistent times (the skipped hour when clocks spring forward) are
//     pushed forward by the gap, e.g. 02:30 on a spring-forward day -> 03:30
//     daylight time.

const dtfCache = new Map();
function formatter(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

// Offset of `tz` from UTC at instant `ms`, in milliseconds (local - UTC).
export function tzOffsetMs(ms, tz) {
  const p = Object.fromEntries(formatter(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUTC - Math.floor(ms / 1000) * 1000;
}

// zonedToUTC('2026-03-08', '09:00', 'America/Toronto') -> '2026-03-08T13:00:00Z'
export function zonedToUTC(date, time, tz) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  // Zone offsets within a day of the wall time bracket any transition.
  const before = tzOffsetMs(wall - 86400_000, tz);
  const after = tzOffsetMs(wall + 86400_000, tz);
  const candidates = [...new Set([before, after])]
    .map((off) => wall - off)
    .filter((t) => tzOffsetMs(t, tz) === wall - t)
    .sort((a, b) => a - b);
  // No candidate: the wall time falls in a spring-forward gap; reading it with
  // the pre-transition offset lands just after the gap.
  const t = candidates.length ? candidates[0] : wall - before;
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// utcToZonedWall('2026-12-12T00:30:00Z', 'America/Winnipeg') -> '2026-12-11T18:30'
export function utcToZonedWall(iso, tz) {
  const ms = Date.parse(iso);
  return new Date(ms + tzOffsetMs(ms, tz)).toISOString().slice(0, 16);
}
