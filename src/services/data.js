'use strict';
const { pool } = require('../db');
const config = require('../config');
const { computeEmployee, normalizeParams } = require('../lib/hours');
const { zonedToUtc, addDays, weekStartOf, isoWeekdayOf, localParts } = require('../lib/tz');

async function getSettings() {
  const [rows] = await pool.query('SELECT `key`, `value` FROM settings');
  const m = {};
  for (const r of rows) m[r.key] = r.value;
  return {
    raw: m,
    photoProbability: Math.min(1, Math.max(0, parseFloat(m.photo_probability ?? '0.15') || 0)),
    minGapSeconds: parseInt(m.min_gap_seconds ?? '30', 10),
    maxOpenHours: parseFloat(m.max_open_hours ?? '16'),
    autoDeductMeal: (m.auto_deduct_meal ?? '1') === '1',
    weekStart: parseInt(m.week_start ?? '1', 10) || 1,
    photoRetentionDays: parseInt(m.photo_retention_days ?? '90', 10),
    companyName: m.company_name || 'CheckerClock',
    employerName: m.employer_name || '',
    employerRfc: m.employer_rfc || '',
    requireClock: (m.require_clock ?? '0') === '1',
    correctionDays: parseInt(m.correction_days ?? '15', 10) || 15,
  };
}

async function getLegalRows() {
  const [rows] = await pool.query('SELECT * FROM legal_params ORDER BY year');
  return rows;
}

/** Devuelve una función getSchedule(dateStr) para la persona. */
async function loadScheduleResolver(employeeId) {
  const [assign] = await pool.query(
    `SELECT es.valid_from, es.valid_to, s.id, s.name, s.shift_type, s.has_meal, s.meal_minutes,
            s.meal_paid, s.tolerance_minutes
       FROM employee_schedules es JOIN schedules s ON s.id = es.schedule_id
      WHERE es.employee_id = ? ORDER BY es.valid_from DESC, es.id DESC`, [employeeId]);
  if (!assign.length) return () => null;
  const ids = [...new Set(assign.map((a) => a.id))];
  const [days] = await pool.query(
    'SELECT schedule_id, weekday, start_time, end_time FROM schedule_days WHERE schedule_id IN (?)', [ids]);
  return (dateStr) => {
    const a = assign.find((x) => x.valid_from <= dateStr && (!x.valid_to || x.valid_to >= dateStr));
    if (!a) return null;
    const d = days.find((x) => x.schedule_id === a.id && x.weekday === isoWeekdayOf(dateStr));
    return {
      schedule: {
        id: a.id, name: a.name, shiftType: a.shift_type, hasMeal: !!a.has_meal,
        mealMinutes: a.meal_minutes, mealPaid: !!a.meal_paid, toleranceMinutes: a.tolerance_minutes,
      },
      day: d ? { startTime: String(d.start_time), endTime: String(d.end_time) } : null,
    };
  };
}

async function loadPunches(employeeId, fromUtc, toUtc) {
  const [rows] = await pool.query(
    `SELECT id, punch_type, punched_at FROM punches
      WHERE employee_id = ? AND voided = 0 AND punched_at >= ? AND punched_at < ?
      ORDER BY punched_at, id`, [employeeId, fromUtc, toUtc]);
  return rows.map((r) => ({ id: r.id, type: r.punch_type, at: new Date(r.punched_at) }));
}

/**
 * Calcula horas de una persona para el rango local [from, to] (YYYY-MM-DD).
 * El resultado se ajusta a semanas completas (semana laboral según configuración).
 */
async function computeRange(employee, from, to, ctx = {}) {
  const settings = ctx.settings || await getSettings();
  const paramsRows = ctx.paramsRows || await getLegalRows();
  const resolver = await loadScheduleResolver(employee.id);

  const wsFrom = weekStartOf(from, settings.weekStart);
  const wsTo = weekStartOf(to, settings.weekStart);
  const weekEndTo = addDays(wsTo, 6);
  const fetchFrom = zonedToUtc(addDays(wsFrom, -2), '00:00:00', config.tz);
  const fetchTo = zonedToUtc(addDays(weekEndTo, 2), '00:00:00', config.tz);
  const punches = await loadPunches(employee.id, fetchFrom, fetchTo);

  const result = computeEmployee({
    punches, getSchedule: resolver, paramsRows,
    settings: { autoDeductMeal: settings.autoDeductMeal, weekStart: settings.weekStart, maxOpenHours: settings.maxOpenHours },
    tz: config.tz, now: new Date(),
  });
  const weeks = result.weeks.filter((w) => w.weekStart >= wsFrom && w.weekStart <= wsTo);
  const anomalies = result.anomalies.filter((a) => {
    const d = localParts(a.at, config.tz).dateStr;
    return d >= wsFrom && d <= weekEndTo;
  });
  const totals = weeks.reduce((t, w) => ({
    workedMin: t.workedMin + w.workedMin,
    ordinaryMin: t.ordinaryMin + w.ordinaryMin,
    overtimeMin: t.overtimeMin + w.overtimeMin,
    otDoubleMin: t.otDoubleMin + w.otDoubleMin,
    otTripleMin: t.otTripleMin + w.otTripleMin,
    otIllegalMin: t.otIllegalMin + w.otIllegalMin,
    lateMin: t.lateMin + w.lateMin,
  }), { workedMin: 0, ordinaryMin: 0, overtimeMin: 0, otDoubleMin: 0, otTripleMin: 0, otIllegalMin: 0, lateMin: 0 });
  return { employee, from: wsFrom, to: weekEndTo, weeks, anomalies, totals };
}

module.exports = { getSettings, getLegalRows, loadScheduleResolver, loadPunches, computeRange, normalizeParams };
