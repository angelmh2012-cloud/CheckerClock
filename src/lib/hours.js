'use strict';
/**
 * Cálculo de horas laboradas y cumplimiento de la jornada (LFT reformada, DOF 01-may-2026).
 *
 * Reglas de este módulo (todas parametrizables en la base de datos):
 *  - Una "sesión" va de una ENTRADA a su SALIDA, aunque cruce la medianoche. El día laboral
 *    (workday) y la semana a la que pertenece se toman de la fecha LOCAL de la ENTRADA.
 *  - Comida: se descuenta el tiempo real entre SALIDA_COMIDA y REGRESO_COMIDA, salvo que el
 *    horario marque la comida como pagada (cuenta como tiempo trabajado).
 *  - Día: lo que exceda el límite diario del turno (8 / 7.5 / 7 h) es tiempo extra.
 *  - Semana: la jornada ordinaria que exceda el tope semanal del año (48/46/44/42/40 h)
 *    también se cuenta como tiempo extra.
 *  - Tiempo extra semanal: hasta `otDoubleWeekly` h al doble; las siguientes hasta
 *    `otTripleWeekly` h al triple; lo demás rebasa el límite legal.
 *
 * Es un módulo puro (sin base de datos) para poder probarlo fácilmente.
 */
const { localParts, zonedToUtc, addDays, weekStartOf, isoWeekdayOf } = require('./tz');

const MIN = 60000;
const toMin = (ms) => Math.round(ms / MIN);

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

/** Convierte una fila de legal_params a un objeto normalizado. */
function normalizeParams(row) {
  return {
    year: num(row.year, 0),
    weeklyMaxHours: num(row.weekly_max_hours, 48),
    otDoubleWeekly: num(row.ot_double_weekly, 9),
    otTripleWeekly: num(row.ot_triple_weekly, 4),
    otDailyMax: num(row.ot_daily_max, 4),
    daily: {
      diurna: num(row.daily_diurna, 8),
      mixta: num(row.daily_mixta, 7.5),
      nocturna: num(row.daily_nocturna, 7),
    },
    dailyAbsoluteMax: num(row.daily_absolute_max, 12),
  };
}

/** Elige los parámetros del año; si no existe, el año anterior más cercano (o el primero). */
function pickParams(rows, year) {
  const list = rows.map(normalizeParams).sort((a, b) => a.year - b.year);
  if (!list.length) return normalizeParams({ year });
  let chosen = list[0];
  for (const p of list) if (p.year <= year) chosen = p;
  return chosen;
}

/** Arma sesiones a partir de checadas ordenadas. */
function buildSessions(punches, { now, maxOpenMs }) {
  const sessions = [];
  const anomalies = [];
  let cur = null;

  const closeIncomplete = (reason) => {
    cur.status = 'incompleta';
    cur.flags.push(reason);
    sessions.push(cur);
    cur = null;
  };

  for (const p of punches) {
    const at = p.at;
    switch (p.type) {
      case 'ENTRADA':
        if (cur) closeIncomplete('Entrada sin salida registrada');
        cur = { start: at, startId: p.id, end: null, meals: [], status: 'abierta', flags: [] };
        break;
      case 'SALIDA_COMIDA': {
        if (!cur) { anomalies.push({ at, punchId: p.id, text: 'Salida a comer sin entrada' }); break; }
        const last = cur.meals[cur.meals.length - 1];
        if (last && !last.in) { anomalies.push({ at, punchId: p.id, text: 'Salida a comer repetida' }); break; }
        cur.meals.push({ out: at, in: null, openAtExit: false });
        break;
      }
      case 'REGRESO_COMIDA': {
        if (!cur) { anomalies.push({ at, punchId: p.id, text: 'Regreso de comer sin entrada' }); break; }
        const last = cur.meals[cur.meals.length - 1];
        if (!last || last.in) { anomalies.push({ at, punchId: p.id, text: 'Regreso de comer sin salida a comer' }); break; }
        last.in = at;
        break;
      }
      case 'SALIDA': {
        if (!cur) { anomalies.push({ at, punchId: p.id, text: 'Salida sin entrada' }); break; }
        const last = cur.meals[cur.meals.length - 1];
        if (last && !last.in) { last.in = at; last.openAtExit = true; cur.flags.push('Salió sin registrar el regreso de comer'); }
        cur.end = at;
        cur.endId = p.id;
        cur.status = 'completa';
        sessions.push(cur);
        cur = null;
        break;
      }
      default:
        anomalies.push({ at, punchId: p.id, text: `Tipo de checada desconocido: ${p.type}` });
    }
  }

  if (cur) {
    if (now - cur.start > maxOpenMs) {
      cur.status = 'incompleta';
      cur.flags.push('Sin salida registrada');
    } else {
      cur.status = 'en_curso';
    }
    sessions.push(cur);
  }
  return { sessions, anomalies };
}

/** Calcula minutos trabajados y datos de puntualidad de una sesión. */
function evalSession(s, { getSchedule, settings, tz, now }) {
  const workday = localParts(s.start, tz).dateStr;
  const sch = getSchedule(workday);
  const schedule = sch ? sch.schedule : null;
  const day = sch ? sch.day : null;
  const out = {
    punchId: s.startId,
    workday,
    start: s.start,
    end: s.end,
    status: s.status,
    flags: [...s.flags],
    scheduleName: schedule ? schedule.name : null,
    shiftType: schedule ? schedule.shiftType : 'diurna',
    grossMin: 0, mealMin: 0, workedMin: 0, lateMin: 0, earlyMin: 0,
  };
  if (s.status === 'incompleta') return out; // no se cuenta hasta que se corrija

  const end = s.status === 'en_curso' ? now : s.end;
  const grossMs = Math.max(0, end - s.start);
  let mealMs = 0;
  for (const m of s.meals) mealMs += Math.max(0, (m.in || end) - m.out);

  if (s.meals.length === 0 && schedule && schedule.hasMeal && settings.autoDeductMeal && grossMs > 4 * 3600000) {
    mealMs = schedule.mealMinutes * MIN;
    out.flags.push('Comida no checada: se descontó la comida programada');
  }
  if (schedule && schedule.hasMeal && s.meals.length && mealMs > (schedule.mealMinutes + schedule.toleranceMinutes) * MIN) {
    out.flags.push(`Comida excedida (${toMin(mealMs)} min de ${schedule.mealMinutes})`);
  }

  const deductMs = schedule && schedule.mealPaid ? 0 : mealMs;
  out.grossMin = toMin(grossMs);
  out.mealMin = toMin(mealMs);
  out.workedMin = Math.max(0, toMin(grossMs - deductMs));
  if (s.status === 'en_curso') out.flags.push('Jornada en curso (cálculo provisional)');

  // Puntualidad
  if (day) {
    const schedStart = zonedToUtc(workday, day.startTime, tz);
    let endDate = workday;
    if (day.endTime <= day.startTime) endDate = addDays(workday, 1);
    const schedEnd = zonedToUtc(endDate, day.endTime, tz);
    out.lateMin = Math.max(0, toMin(s.start - schedStart) - schedule.toleranceMinutes);
    if (s.status === 'completa') out.earlyMin = Math.max(0, toMin(schedEnd - s.end));
  } else if (schedule) {
    out.flags.push('Trabajó en día de descanso del horario');
  }
  return out;
}

/**
 * Calcula todo para una persona.
 * @param {object} a
 *  - punches: [{id, type, at:Date}] no anuladas, ordenadas ascendente
 *  - getSchedule(dateStr) -> {schedule:{name,shiftType,hasMeal,mealMinutes,mealPaid,toleranceMinutes}, day:{startTime,endTime}|null} | null
 *  - paramsRows: filas de legal_params
 *  - settings: {autoDeductMeal:boolean, weekStart:1..7, maxOpenHours:number}
 *  - tz, now
 */
function computeEmployee({ punches, getSchedule, paramsRows, settings, tz, now = new Date() }) {
  const st = {
    autoDeductMeal: settings.autoDeductMeal !== false,
    weekStart: settings.weekStart || 1,
    maxOpenHours: settings.maxOpenHours || 16,
  };
  const built = buildSessions(punches, { now, maxOpenMs: st.maxOpenHours * 3600000 });
  const sessions = built.sessions.map((s) => evalSession(s, { getSchedule, settings: st, tz, now }));

  // Agrupar por semana -> día
  const weeksMap = new Map();
  for (const s of sessions) {
    const ws = weekStartOf(s.workday, st.weekStart);
    if (!weeksMap.has(ws)) weeksMap.set(ws, new Map());
    const days = weeksMap.get(ws);
    if (!days.has(s.workday)) days.set(s.workday, []);
    days.get(s.workday).push(s);
  }

  const weeks = [];
  for (const [ws, daysMap] of [...weeksMap.entries()].sort()) {
    const year = Number(ws.slice(0, 4));
    const params = pickParams(paramsRows, year);
    const capMin = Math.round(params.weeklyMaxHours * 60);
    const alerts = [];
    let level = 0; // 0 ok, 1 advertencia, 2 incumple
    const raise = (lv, text) => { level = Math.max(level, lv); alerts.push(text); };

    const days = [];
    let ordinarySum = 0, dailyOtSum = 0, sundayMin = 0, workedTotal = 0, daysWithOt = 0;
    for (const [date, list] of [...daysMap.entries()].sort()) {
      const workedMin = list.reduce((a, s) => a + s.workedMin, 0);
      const shift = list.find((s) => s.workedMin > 0)?.shiftType || list[0].shiftType || 'diurna';
      const limitMin = Math.round(params.daily[shift] * 60);
      const ordinaryMin = Math.min(workedMin, limitMin);
      const overtimeMin = Math.max(0, workedMin - limitMin);
      const flags = [];
      if (workedMin > params.dailyAbsoluteMax * 60) {
        flags.push(`Rebasa ${params.dailyAbsoluteMax} h en el día`);
        raise(2, `${date}: jornada + tiempo extra rebasa ${params.dailyAbsoluteMax} h (LFT art. 68)`);
      }
      if (overtimeMin > params.otDailyMax * 60) {
        flags.push(`Más de ${params.otDailyMax} h extra en el día`);
        raise(1, `${date}: más de ${params.otDailyMax} h extra en un día`);
      }
      if (overtimeMin > 0) daysWithOt++;
      if (isoWeekdayOf(date) === 7) sundayMin += workedMin;
      ordinarySum += ordinaryMin;
      dailyOtSum += overtimeMin;
      workedTotal += workedMin;

      const late = list.length ? list[0].lateMin : 0;
      const early = list.reduce((a, s) => a + s.earlyMin, 0);
      for (const s of list) {
        if (s.status === 'incompleta') raise(1, `${date}: checada de entrada sin salida (hay que corregirla)`);
      }
      days.push({
        date, weekday: isoWeekdayOf(date), limitMin, workedMin, ordinaryMin, overtimeMin,
        lateMin: late, earlyMin: early, flags, sessions: list,
      });
    }

    const weeklyExcess = Math.max(0, ordinarySum - capMin);
    if (weeklyExcess > 0) {
      raise(1, `Rebasa la jornada semanal ordinaria de ${params.weeklyMaxHours} h: ${(weeklyExcess / 60).toFixed(1)} h se cuentan como tiempo extra`);
    }
    const otTotal = dailyOtSum + weeklyExcess;
    const otDouble = Math.min(otTotal, Math.round(params.otDoubleWeekly * 60));
    const otTriple = Math.min(otTotal - otDouble, Math.round(params.otTripleWeekly * 60));
    const otIllegal = otTotal - otDouble - otTriple;
    if (otIllegal > 0) {
      raise(2, `Tiempo extra semanal rebasa el máximo legal (${params.otDoubleWeekly + params.otTripleWeekly} h): ${(otIllegal / 60).toFixed(1)} h de más`);
    }
    if (daysWithOt > 4) raise(1, 'Tiempo extra en más de 4 días de la semana');

    const distinctDays = days.filter((d) => d.workedMin > 0).length;
    if (distinctDays >= 7) raise(2, 'Trabajó los 7 días de la semana sin día de descanso (LFT art. 69)');
    if (sundayMin > 0) alerts.push(`Trabajó domingo (${(sundayMin / 60).toFixed(1)} h): corresponde prima dominical del 25 %`);

    weeks.push({
      weekStart: ws, weekEnd: addDays(ws, 6), year, params,
      capMin, workedMin: workedTotal, ordinaryMin: ordinarySum - weeklyExcess,
      overtimeMin: otTotal, otDoubleMin: otDouble, otTripleMin: otTriple, otIllegalMin: otIllegal,
      sundayMin, daysWorked: distinctDays,
      lateMin: days.reduce((a, d) => a + d.lateMin, 0),
      status: level === 0 ? 'ok' : level === 1 ? 'advertencia' : 'incumple',
      alerts, days,
    });
  }
  return { weeks, sessions, anomalies: built.anomalies };
}

/** Estado actual de una persona y checadas permitidas (para el kiosko). */
function nextAllowed({ lastPunch, schedule, now, maxOpenHours = 16, mealTakenInSession = false }) {
  const stale = lastPunch && lastPunch.type !== 'SALIDA' &&
    (now - lastPunch.at) > maxOpenHours * 3600000;
  if (!lastPunch || lastPunch.type === 'SALIDA' || stale) {
    return { allowed: ['ENTRADA'], stale: !!stale };
  }
  if (lastPunch.type === 'SALIDA_COMIDA') return { allowed: ['REGRESO_COMIDA'], stale: false };
  // ENTRADA o REGRESO_COMIDA
  const allowed = ['SALIDA'];
  const mealPossible = !schedule || schedule.hasMeal;
  if (mealPossible && !mealTakenInSession) allowed.unshift('SALIDA_COMIDA');
  return { allowed, stale: false };
}

module.exports = { normalizeParams, pickParams, buildSessions, evalSession, computeEmployee, nextAllowed };
