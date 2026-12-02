'use strict';
// Utilidades de zona horaria sin dependencias externas (usa Intl).

const fmtCache = new Map();
function dtf(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Descompone un instante (Date) en partes locales de la zona tz. */
function localParts(date, tz) {
  const o = {};
  for (const p of dtf(tz).formatToParts(date)) o[p.type] = p.value;
  const y = +o.year, m = +o.month, d = +o.day;
  const hh = +o.hour % 24;
  return {
    y, m, d, h: hh, mi: +o.minute, s: +o.second,
    dateStr: `${o.year}-${o.month}-${o.day}`,
    isoWeekday: isoWeekdayOf(`${o.year}-${o.month}-${o.day}`),
  };
}

/** Desfase (ms) de tz respecto a UTC en el instante dado. */
function tzOffsetMs(utcMs, tz) {
  const p = localParts(new Date(utcMs), tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** 'YYYY-MM-DD' + 'HH:MM[:SS]' hora local en tz  ->  Date (UTC). */
function zonedToUtc(dateStr, timeStr, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mi, ss] = (timeStr || '00:00:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mi || 0, ss || 0);
  let off = tzOffsetMs(guess, tz);
  let t = guess - off;
  const off2 = tzOffsetMs(t, tz);
  if (off2 !== off) t = guess - off2;
  return new Date(t);
}

function isoWeekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=domingo
  return wd === 0 ? 7 : wd;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** Primer día de la semana laboral que contiene dateStr (weekStart: 1=lunes..7=domingo). */
function weekStartOf(dateStr, weekStart = 1) {
  const wd = isoWeekdayOf(dateStr);
  const diff = (wd - weekStart + 7) % 7;
  return addDays(dateStr, -diff);
}

function diffDays(a, b) {
  const pa = a.split('-').map(Number), pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
}

module.exports = { localParts, zonedToUtc, isoWeekdayOf, addDays, weekStartOf, diffDays };
