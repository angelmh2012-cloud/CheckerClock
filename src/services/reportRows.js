'use strict';
// Cálculo y armado de reportes compartido por reportes en vivo, exportaciones y cierres.
const { pool } = require('../db');
const config = require('../config');
const { httpError } = require('../middleware');
const { computeRange, getSettings, getLegalRows, loadScheduleResolver } = require('./data');
const { scopeOf, scopeSql, descendants } = require('./scope');
const { localParts, addDays } = require('../lib/tz');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAYS = ['', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const STATUS = { ok: 'Cumple', advertencia: 'Advertencia', incumple: 'No cumple' };
const hrs = (min) => Math.round((min / 60) * 100) / 100;
const hhmm = (d) => {
  if (!d) return '';
  const p = localParts(new Date(d), config.tz);
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
};
const todayLocal = () => localParts(new Date(), config.tz).dateStr;

/**
 * Calcula las horas de las personas del alcance del usuario para [from, to].
 * q: { from, to, employee_id?, department_id?, include_ended? }  scope: null | ids de departamento
 */
async function buildReport(q, scope) {
  const { from, to, employee_id, department_id } = q;
  if (!DATE_RE.test(String(from || '')) || !DATE_RE.test(String(to || ''))) throw httpError(400, 'Indica fechas (from, to) en formato AAAA-MM-DD');
  if (to < from) throw httpError(400, 'La fecha final es anterior a la inicial');
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);
  if ((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000 > 100) throw httpError(400, 'El rango máximo es de 100 días');

  const [scopeCond, scopeArgs] = scopeSql(scope, 'e');
  const where = [scopeCond]; const args = [...scopeArgs];
  if (employee_id) { where.push('e.id = ?'); args.push(employee_id); }
  else if (q.include_ended) { where.push('(e.active = 1 OR e.ended_on >= ?)'); args.push(from); }
  else where.push('e.active = 1');
  if (department_id) {
    const ids = await descendants(department_id);
    where.push('e.department_id IN (?)'); args.push(ids);
  }
  const [emps] = await pool.query(
    `SELECT e.id, e.employee_code, e.curp, e.full_name, e.department_id, COALESCE(d.name, e.department) AS department,
            e.job_title, e.hired_on, e.ended_on, e.registry_exempt
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
      WHERE ${where.join(' AND ')} ORDER BY COALESCE(d.name, e.department), e.full_name`, args);
  const ctx = { settings: await getSettings(), paramsRows: await getLegalRows() };
  const results = [];
  for (const e of emps) results.push(await computeRange(e, from, to, ctx));
  return { from, to, results, settings: ctx.settings, paramsRows: ctx.paramsRows };
}

const inRange = (date, rep) => date >= rep.from && date <= rep.to;

function weeklyRows(rep) {
  const rows = [];
  for (const r of rep.results) {
    for (const w of r.weeks) {
      rows.push({
        'No. empleado': r.employee.employee_code, 'Nombre': r.employee.full_name, 'Departamento': r.employee.department || '',
        'Semana del': w.weekStart, 'al': w.weekEnd,
        'Tope semanal (h)': hrs(w.capMin), 'Horas trabajadas': hrs(w.workedMin), 'Horas ordinarias': hrs(w.ordinaryMin),
        'Horas extra': hrs(w.overtimeMin), 'Extra al doble (h)': hrs(w.otDoubleMin), 'Extra al triple (h)': hrs(w.otTripleMin),
        'Excede máximo legal (h)': hrs(w.otIllegalMin), 'Horas en domingo': hrs(w.sundayMin),
        'Días trabajados': w.daysWorked, 'Retardo (min)': w.lateMin,
        'Cumplimiento': STATUS[w.status], 'Alertas': w.alerts.join(' | '),
      });
    }
  }
  return rows;
}

function dayCells(d) {
  const ss = d.sessions;
  return {
    entrada: ss.map((s) => hhmm(s.start)).join(' / '),
    salida: ss.map((s) => (s.end ? hhmm(s.end) + (localParts(new Date(s.end), config.tz).dateStr !== d.date ? ' (+1)' : '') : '—')).join(' / '),
    comida: ss.reduce((a, s) => a + s.mealMin, 0),
    obs: [...d.flags, ...ss.flatMap((s) => s.flags)].join(' | '),
  };
}

function dailyRows(rep) {
  const rows = [];
  for (const r of rep.results) {
    for (const w of r.weeks) {
      for (const d of w.days) {
        const c = dayCells(d);
        rows.push({
          'No. empleado': r.employee.employee_code, 'Nombre': r.employee.full_name,
          'Fecha': d.date, 'Día': DAYS[d.weekday], 'Entrada': c.entrada, 'Salida': c.salida,
          'Comida (min)': c.comida,
          'Horas trabajadas': hrs(d.workedMin), 'Horas ordinarias': hrs(d.ordinaryMin), 'Horas extra (diarias)': hrs(d.overtimeMin),
          'Retardo (min)': d.lateMin, 'Salida anticipada (min)': d.earlyMin,
          'Horario': d.sessions[0] ? d.sessions[0].scheduleName || '' : '',
          'Observaciones': c.obs,
        });
      }
    }
  }
  return rows;
}

// ---------------------------------------------------------------- incidencias y cumplimiento laboral
async function loadHolidays(from, to) {
  const [rows] = await pool.query('SELECT holiday_date, name FROM holidays WHERE active = 1 AND holiday_date BETWEEN ? AND ?', [from, to]);
  const m = new Map();
  rows.forEach((r) => m.set(typeof r.holiday_date === 'string' ? r.holiday_date : new Date(r.holiday_date).toISOString().slice(0, 10), r.name));
  return m;
}

async function loadIncidents(employeeIds, from, to, statuses = ['aprobada']) {
  if (!employeeIds.length) return [];
  const [rows] = await pool.query(
    `SELECT i.id, i.employee_id, i.start_date, i.end_date, i.days, i.status, i.reference, t.code, t.name AS type_name, t.category, t.paid
       FROM incidents i JOIN incident_types t ON t.id = i.type_id
      WHERE i.employee_id IN (?) AND i.status IN (?) AND i.start_date <= ? AND i.end_date >= ?`,
    [employeeIds, statuses, to, from]);
  return rows;
}

/**
 * Cumplimiento de descansos y pagos especiales por persona (LFT art. 69, 71, 73, 74):
 * domingos trabajados (prima 25 %), festivos trabajados (pago triple), descansos del horario trabajados
 * (pago doble adicional), semanas sin día de descanso y faltas sin justificar.
 */
async function laborCompliance(rep) {
  const holidays = await loadHolidays(rep.from, rep.to);
  const ids = rep.results.map((r) => r.employee.id);
  const incidents = await loadIncidents(ids, rep.from, rep.to);
  const today = todayLocal();
  const out = [];
  for (const r of rep.results) {
    const e = r.employee;
    const resolver = await loadScheduleResolver(e.id);
    const worked = new Map();
    r.weeks.forEach((w) => w.days.forEach((d) => { if (d.workedMin > 0) worked.set(d.date, d); }));
    const mine = incidents.filter((i) => i.employee_id === e.id);
    const covered = (date) => mine.find((i) => i.start_date <= date && i.end_date >= date);
    const res = {
      employee_id: e.id, sundays: [], holidays: [], restDays: [], weeksWithoutRest: [], absences: [],
      incidentDays: { vacaciones: 0, permiso: 0, incapacidad: 0, falta: 0, otro: 0 },
    };
    for (const [date, d] of worked) {
      if (!inRange(date, rep)) continue;
      const sch = resolver(date);
      if (d.weekday === 7) res.sundays.push(date);
      if (holidays.has(date)) res.holidays.push({ date, name: holidays.get(date) });
      else if (sch && !sch.day) res.restDays.push(date);
    }
    r.weeks.forEach((w) => { if (w.daysWorked >= 7 && w.weekEnd <= rep.to) res.weeksWithoutRest.push(w.weekStart); });
    // Faltas sin justificar: día laborable del horario, sin checadas, sin festivo y sin incidencia aprobada
    const start = e.hired_on && e.hired_on > rep.from ? e.hired_on : rep.from;
    let end = rep.to < today ? rep.to : addDays(today, -1);
    if (e.ended_on && e.ended_on < end) end = e.ended_on;
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const sch = resolver(d);
      if (!sch || !sch.day || holidays.has(d) || worked.has(d) || covered(d)) continue;
      res.absences.push(d);
    }
    // Días por categoría de incidencia dentro del rango
    for (const i of mine) {
      const from = i.start_date < rep.from ? rep.from : i.start_date;
      const to = i.end_date > rep.to ? rep.to : i.end_date;
      let n = 0;
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const sch = resolver(d);
        const works = sch ? !!sch.day : true;
        if (works && !holidays.has(d)) n += 1;
      }
      res.incidentDays[i.category] += n;
    }
    out.push(res);
  }
  return { holidays: [...holidays].map(([date, name]) => ({ date, name })), employees: out, incidents };
}

/** Resumen gerencial por departamento y total de la empresa. */
function summarize(rep, labor) {
  const byEmp = new Map(labor.employees.map((l) => [l.employee_id, l]));
  const groups = new Map();
  const blank = (name) => ({
    department: name, employees: 0, workedMin: 0, ordinaryMin: 0, overtimeMin: 0, otDoubleMin: 0, otTripleMin: 0,
    otIllegalMin: 0, lateMin: 0, weeksOk: 0, weeksWarn: 0, weeksFail: 0, sundays: 0, holidays: 0, restDays: 0,
    weeksWithoutRest: 0, absences: 0, vacationDays: 0, permitDays: 0, sickDays: 0,
  });
  const add = (g, r, l) => {
    g.employees += 1;
    for (const k of ['workedMin', 'ordinaryMin', 'overtimeMin', 'otDoubleMin', 'otTripleMin', 'otIllegalMin', 'lateMin']) g[k] += r.totals[k] || 0;
    r.weeks.forEach((w) => { if (w.status === 'ok') g.weeksOk += 1; else if (w.status === 'advertencia') g.weeksWarn += 1; else g.weeksFail += 1; });
    if (l) {
      g.sundays += l.sundays.length; g.holidays += l.holidays.length; g.restDays += l.restDays.length;
      g.weeksWithoutRest += l.weeksWithoutRest.length; g.absences += l.absences.length;
      g.vacationDays += l.incidentDays.vacaciones; g.permitDays += l.incidentDays.permiso; g.sickDays += l.incidentDays.incapacidad;
    }
  };
  const total = blank('Total empresa');
  for (const r of rep.results) {
    const name = r.employee.department || 'Sin departamento';
    if (!groups.has(name)) groups.set(name, blank(name));
    const l = byEmp.get(r.employee.id);
    add(groups.get(name), r, l); add(total, r, l);
  }
  return { total, departments: [...groups.values()] };
}

/** Filas con los datos que debe contener el registro electrónico de jornada (art. 132 fr. XXXIV). */
function registryRows(rep, labor, { includeExempt = false } = {}) {
  const s = rep.settings;
  const incByEmp = new Map();
  (labor ? labor.incidents : []).forEach((i) => incByEmp.set(i.employee_id, [...(incByEmp.get(i.employee_id) || []), i]));
  const rows = [];
  for (const r of rep.results) {
    const e = r.employee;
    if (e.registry_exempt && !includeExempt) continue;
    const incs = incByEmp.get(e.id) || [];
    for (const w of r.weeks) {
      for (const d of w.days) {
        if (!inRange(d.date, rep)) continue;
        const c = dayCells(d);
        const inc = incs.filter((i) => i.start_date <= d.date && i.end_date >= d.date).map((i) => i.type_name);
        rows.push({
          patron_nombre: s.employerName || s.companyName, patron_rfc: s.employerRfc || '',
          trabajador_no: e.employee_code, trabajador_nombre: e.full_name, trabajador_curp: e.curp, trabajador_puesto: e.job_title || '',
          departamento: e.department || '',
          fecha: d.date, hora_inicio: c.entrada, hora_fin: c.salida,
          horas_ordinarias: hrs(d.ordinaryMin), horas_extra: hrs(d.overtimeMin), horas_totales: hrs(d.workedMin),
          descanso_comida_min: c.comida,
          incidencias: [...inc, ...(d.lateMin ? [`Retardo ${d.lateMin} min`] : []), ...(c.obs ? [c.obs] : [])].join(' | '),
        });
      }
    }
  }
  return rows;
}

module.exports = {
  DATE_RE, DAYS, STATUS, hrs, hhmm, todayLocal, buildReport, weeklyRows, dailyRows, loadHolidays, loadIncidents,
  laborCompliance, summarize, registryRows, scopeOf,
};
