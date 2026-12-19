'use strict';
// Reglas de la Ley Federal del Trabajo que no dependen de la base de datos (funciones puras).
// Referencias: art. 74 (descansos obligatorios), art. 76 y 78-81 (vacaciones), art. 71 y 73 (domingo y descanso
// laborado), art. 132 fr. XXXIV (registro electrónico de jornada). VERIFICAR contra el texto vigente.
const { addDays, isoWeekdayOf } = require('./tz');

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

/** Fecha (YYYY-MM-DD) del n-ésimo día de la semana (1=lun..7=dom) del mes. */
function nthWeekday(year, month, isoWeekday, n) {
  let d = ymd(year, month, 1);
  while (isoWeekdayOf(d) !== isoWeekday) d = addDays(d, 1);
  return addDays(d, 7 * (n - 1));
}

/**
 * Días de descanso obligatorio del art. 74 LFT para un año.
 * I 1-ene · II 1.er lunes de feb · III 3.er lunes de mar · IV 1-may · V 16-sep ·
 * VI 3.er lunes de nov · VII 1-oct cada 6 años (transmisión del Poder Ejecutivo; 2024, 2030, ...) ·
 * VIII 25-dic. La fracción IX (jornada electoral) se captura a mano porque depende de la autoridad electoral.
 */
function mandatoryHolidays(year) {
  const list = [
    { date: ymd(year, 1, 1), name: 'Año Nuevo', ref: 'art. 74 fr. I' },
    { date: nthWeekday(year, 2, 1, 1), name: 'Día de la Constitución (primer lunes de febrero)', ref: 'art. 74 fr. II' },
    { date: nthWeekday(year, 3, 1, 3), name: 'Natalicio de Benito Juárez (tercer lunes de marzo)', ref: 'art. 74 fr. III' },
    { date: ymd(year, 5, 1), name: 'Día del Trabajo', ref: 'art. 74 fr. IV' },
    { date: ymd(year, 9, 16), name: 'Día de la Independencia', ref: 'art. 74 fr. V' },
    { date: nthWeekday(year, 11, 1, 3), name: 'Revolución Mexicana (tercer lunes de noviembre)', ref: 'art. 74 fr. VI' },
    { date: ymd(year, 12, 25), name: 'Navidad', ref: 'art. 74 fr. VIII' },
  ];
  if (year >= 2024 && (year - 2024) % 6 === 0) {
    list.push({ date: ymd(year, 10, 1), name: 'Transmisión del Poder Ejecutivo Federal', ref: 'art. 74 fr. VII' });
  }
  return list.sort((a, b) => a.date.localeCompare(b.date));
}

/** Días de vacaciones por años de servicio cumplidos (art. 76 reformado, vigente desde 2023). */
function vacationDays(years) {
  if (!Number.isFinite(years) || years < 1) return 0;
  if (years <= 5) return 10 + 2 * years;             // 1→12, 2→14, 3→16, 4→18, 5→20
  return 20 + 2 * Math.ceil((years - 5) / 5);        // 6-10→22, 11-15→24, 16-20→26 ...
}

/** Suma meses a una fecha YYYY-MM-DD conservando el día (o el último día del mes). */
function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = m - 1 + n;
  const yy = y + Math.floor(t / 12);
  const mm = ((t % 12) + 12) % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return ymd(yy, mm + 1, Math.min(d, last));
}

/** Aniversario n-ésimo del ingreso (29-feb cae a 28-feb en años no bisiestos). */
const anniversary = (hiredOn, n) => addMonths(hiredOn, 12 * n);

/** Años de servicio cumplidos a la fecha asOf. */
function serviceYears(hiredOn, asOf) {
  if (!hiredOn || asOf < hiredOn) return 0;
  let y = Number(asOf.slice(0, 4)) - Number(hiredOn.slice(0, 4));
  while (y > 0 && anniversary(hiredOn, y) > asOf) y -= 1;
  return Math.max(0, y);
}

/**
 * Periodos vacacionales de una persona. El periodo n (n>=1) nace en su n-ésimo aniversario y se
 * disfruta, a más tardar, dentro de los 6 meses siguientes (art. 81).
 * takenIn(from, to) -> días tomados cuyo inicio cae en [from, to).
 */
function vacationPeriods(hiredOn, asOf, takenIn) {
  const years = serviceYears(hiredOn, asOf);
  const out = [];
  for (let n = 1; n <= years; n++) {
    const from = anniversary(hiredOn, n);
    const to = anniversary(hiredOn, n + 1);
    const entitled = vacationDays(n);
    const taken = takenIn(from, to);
    const pending = Math.max(0, entitled - taken);
    const deadline = addMonths(from, 6);
    out.push({
      period: n, from, to, entitled, taken, pending, deadline,
      overdue: pending > 0 && asOf > deadline,
      current: n === years,
      premiumDays: taken, // la prima vacacional (25 %) se calcula sobre los días disfrutados (art. 80)
    });
  }
  return out;
}

/** Escalón del registro electrónico de jornada según el tamaño del centro de trabajo (disposiciones STPS 16-dic-2026). */
function registryRollout(headcount) {
  if (headcount >= 251) return { tier: 'grande', label: 'Grande (251 o más personas)', from: '2027-05-01' };
  if (headcount >= 51) return { tier: 'mediano', label: 'Mediano (51 a 250 personas)', from: '2029-01-01' };
  if (headcount >= 11) return { tier: 'pequeño', label: 'Pequeño (11 a 50 personas)', from: '2030-01-01' };
  return { tier: 'micro', label: 'Micro (1 a 10 personas)', from: null };
}

/** Días laborables entre dos fechas según el horario de la persona (sin festivos ni descansos). */
function countWorkdays(from, to, resolver, holidaySet) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (holidaySet && holidaySet.has(d)) continue;
    const r = resolver ? resolver(d) : null;
    const works = r ? !!r.day : isoWeekdayOf(d) <= 5; // sin horario: lunes a viernes
    if (works) n += 1;
  }
  return n;
}

module.exports = {
  nthWeekday, mandatoryHolidays, vacationDays, addMonths, anniversary, serviceYears,
  vacationPeriods, registryRollout, countWorkdays,
};
