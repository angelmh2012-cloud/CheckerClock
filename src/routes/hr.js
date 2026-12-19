'use strict';
// Recursos humanos: incidencias, vacaciones (LFT art. 76-81), días festivos (art. 74) y solicitudes de corrección.
const express = require('express');
const { pool, audit } = require('../db');
const { wrap, httpError, requireAuth, onlyAdmin } = require('../middleware');
const { scopeOf, scopeSql, employeeInScope } = require('../services/scope');
const { loadScheduleResolver, getSettings } = require('../services/data');
const { todayLocal, loadHolidays } = require('../services/reportRows');
const L = require('../lib/legal');
const { addDays } = require('../lib/tz');

const router = express.Router();
router.use(requireAuth);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, max, name, required = true) => {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw httpError(400, `${name} es obligatorio`);
  if (s.length > max) throw httpError(400, `${name} es demasiado largo`);
  return s || null;
};
// Escribir: administrador o jefe de área (este último solo dentro de su departamento)
const canWriteHR = (req, res, next) => {
  if (req.method === 'GET' || ['admin', 'manager'].includes(req.admin.role)) return next();
  return res.status(403).json({ error: 'Tu usuario es de solo consulta' });
};
const dateOf = (v) => (typeof v === 'string' ? v : new Date(v).toISOString().slice(0, 10));

// ------------------------------------------------------------------ Catálogo de tipos de incidencia
router.get('/incident-types', wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM incident_types ORDER BY active DESC, category, name');
  res.json(rows);
}));
const CATS = ['vacaciones', 'permiso', 'incapacidad', 'falta', 'otro'];
function typeBody(b) {
  const code = str(b.code, 10, 'Clave').toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(code)) throw httpError(400, 'Clave: 2-10 letras o números');
  if (!CATS.includes(b.category)) throw httpError(400, 'Categoría inválida');
  return { code, name: str(b.name, 80, 'Nombre'), category: b.category, paid: b.paid ? 1 : 0, active: b.active === undefined ? 1 : (b.active ? 1 : 0) };
}
router.post('/incident-types', onlyAdmin, wrap(async (req, res) => {
  const t = typeBody(req.body || {});
  const [r] = await pool.query('INSERT INTO incident_types (code, name, category, paid, active) VALUES (?,?,?,?,?)', [t.code, t.name, t.category, t.paid, t.active]);
  await audit(req.admin.id, 'create', 'incident_type', r.insertId, t);
  res.status(201).json({ id: r.insertId });
}));
router.put('/incident-types/:id', onlyAdmin, wrap(async (req, res) => {
  const t = typeBody(req.body || {});
  const [r] = await pool.query('UPDATE incident_types SET code=?, name=?, category=?, paid=?, active=? WHERE id=?', [t.code, t.name, t.category, t.paid, t.active, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Tipo no encontrado');
  await audit(req.admin.id, 'update', 'incident_type', req.params.id, t);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Incidencias
router.get('/incidents', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [cond, args] = scopeSql(scope, 'e');
  const where = [cond];
  const { status, employee_id, type_id, from, to } = req.query;
  if (status) { where.push('i.status = ?'); args.push(status); }
  if (employee_id) { where.push('i.employee_id = ?'); args.push(employee_id); }
  if (type_id) { where.push('i.type_id = ?'); args.push(type_id); }
  if (from && DATE_RE.test(from)) { where.push('i.end_date >= ?'); args.push(from); }
  if (to && DATE_RE.test(to)) { where.push('i.start_date <= ?'); args.push(to); }
  const [rows] = await pool.query(
    `SELECT i.id, i.employee_id, e.employee_code, e.full_name, COALESCE(d.name, e.department) AS department,
            i.type_id, t.code AS type_code, t.name AS type_name, t.category, t.paid,
            i.start_date, i.end_date, i.days, i.status, i.reason, i.reference, i.decision_note, i.decided_at,
            ru.username AS requested_by, du.username AS decided_by, i.created_at
       FROM incidents i JOIN employees e ON e.id = i.employee_id
       LEFT JOIN departments d ON d.id = e.department_id
       JOIN incident_types t ON t.id = i.type_id
       LEFT JOIN admins ru ON ru.id = i.requested_by LEFT JOIN admins du ON du.id = i.decided_by
      WHERE ${where.join(' AND ')} ORDER BY i.start_date DESC, i.id DESC LIMIT 500`, args);
  res.json(rows);
}));

/** Saldo vacacional de una persona (períodos de servicio, días tomados y pendientes). */
async function vacationBalance(emp, asOf) {
  if (!emp.hired_on) return { hired: false, years: 0, periods: [], pendingApproval: 0 };
  const [inc] = await pool.query(
    `SELECT i.start_date, i.days, i.status FROM incidents i JOIN incident_types t ON t.id = i.type_id
      WHERE i.employee_id = ? AND t.category = 'vacaciones' AND i.status IN ('aprobada','pendiente')`, [emp.id]);
  const rows = inc.map((i) => ({ start: dateOf(i.start_date), days: i.days, status: i.status }));
  const taken = (from, to, status) => rows.filter((r) => r.status === status && r.start >= from && r.start < to).reduce((a, r) => a + r.days, 0);
  const periods = L.vacationPeriods(emp.hired_on, asOf, (f, t) => taken(f, t, 'aprobada'))
    .map((p) => ({ ...p, requested: taken(p.from, p.to, 'pendiente') }));
  const years = L.serviceYears(emp.hired_on, asOf);
  return {
    hired: true, years, periods, nextAnniversary: L.anniversary(emp.hired_on, years + 1),
    nextEntitlement: L.vacationDays(years + 1),
    pendingTotal: periods.reduce((a, p) => a + p.pending, 0),
    overdueDays: periods.filter((p) => p.overdue).reduce((a, p) => a + p.pending, 0),
    pendingApproval: rows.filter((r) => r.status === 'pendiente').reduce((a, r) => a + r.days, 0),
  };
}

router.post('/incidents', canWriteHR, wrap(async (req, res) => {
  const b = req.body || {};
  const scope = await scopeOf(req.admin);
  if (!(await employeeInScope(scope, b.employee_id))) throw httpError(403, 'Esa persona está fuera de tu departamento');
  const [emps] = await pool.query('SELECT id, hired_on FROM employees WHERE id = ?', [b.employee_id]);
  if (!emps.length) throw httpError(404, 'Persona no encontrada');
  const [types] = await pool.query('SELECT * FROM incident_types WHERE id = ? AND active = 1', [b.type_id]);
  if (!types.length) throw httpError(400, 'Tipo de incidencia inválido');
  const type = types[0];
  const start = String(b.start_date || ''); const end = String(b.end_date || b.start_date || '');
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) throw httpError(400, 'Fechas inválidas');
  if (end < start) throw httpError(400, 'La fecha final es anterior a la inicial');
  if ((Date.parse(end) - Date.parse(start)) / 86400000 > 400) throw httpError(400, 'El periodo es demasiado largo');

  const [over] = await pool.query(
    `SELECT id FROM incidents WHERE employee_id = ? AND status IN ('pendiente','aprobada') AND start_date <= ? AND end_date >= ? LIMIT 1`,
    [b.employee_id, end, start]);
  if (over.length) throw httpError(409, 'La persona ya tiene una incidencia en esas fechas');

  const resolver = await loadScheduleResolver(b.employee_id);
  const hol = await loadHolidays(start, end);
  const days = L.countWorkdays(start, end, resolver, new Set(hol.keys()));
  if (days < 1 && type.category !== 'incapacidad') throw httpError(400, 'Ese periodo no incluye días laborables según su horario');

  const warnings = [];
  if (type.category === 'vacaciones') {
    if (!emps[0].hired_on) warnings.push('La persona no tiene fecha de ingreso: no se puede calcular su saldo de vacaciones.');
    else {
      const bal = await vacationBalance(emps[0], todayLocal());
      if (bal.years < 1) warnings.push('Aún no cumple un año de servicio (art. 76): se está concediendo antes de generar el derecho.');
      else if (days > bal.pendingTotal) warnings.push(`Solicita ${days} días y su saldo pendiente es de ${bal.pendingTotal}.`);
    }
  }
  const approve = req.admin.role === 'admin' && b.approve ? 1 : 0;
  const [r] = await pool.query(
    `INSERT INTO incidents (employee_id, type_id, start_date, end_date, days, status, reason, reference, requested_by, decided_by, decided_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [b.employee_id, type.id, start, end, days, approve ? 'aprobada' : 'pendiente', str(b.reason, 255, 'Motivo', false),
      str(b.reference, 100, 'Folio', false), req.admin.id, approve ? req.admin.id : null, approve ? new Date() : null]);
  await audit(req.admin.id, 'create', 'incident', r.insertId, { employee_id: b.employee_id, type: type.code, start, end, days, approved: !!approve });
  res.status(201).json({ id: r.insertId, days, warnings });
}));

router.post('/incidents/:id/decide', canWriteHR, wrap(async (req, res) => {
  const decision = req.body && req.body.decision;
  if (!['aprobada', 'rechazada'].includes(decision)) throw httpError(400, 'Decisión inválida');
  const [rows] = await pool.query('SELECT id, employee_id, status FROM incidents WHERE id = ?', [req.params.id]);
  if (!rows.length) throw httpError(404, 'Incidencia no encontrada');
  if (!(await employeeInScope(await scopeOf(req.admin), rows[0].employee_id))) throw httpError(403, 'Fuera de tu departamento');
  if (rows[0].status !== 'pendiente') throw httpError(409, 'La incidencia ya fue resuelta');
  const note = str(req.body.note, 255, 'El motivo del rechazo', decision === 'rechazada');
  await pool.query('UPDATE incidents SET status = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(), decision_note = ? WHERE id = ?', [decision, req.admin.id, note, req.params.id]);
  await audit(req.admin.id, decision === 'aprobada' ? 'approve' : 'reject', 'incident', req.params.id, { note });
  res.json({ ok: true });
}));

// Cancelar una incidencia (nunca se borra: queda como cancelada con su motivo)
router.post('/incidents/:id/cancel', onlyAdmin, wrap(async (req, res) => {
  const note = str(req.body && req.body.note, 255, 'El motivo');
  const [r] = await pool.query("UPDATE incidents SET status = 'cancelada', decided_by = ?, decided_at = UTC_TIMESTAMP(), decision_note = ? WHERE id = ? AND status IN ('pendiente','aprobada')", [req.admin.id, note, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Incidencia no encontrada o ya cancelada');
  await audit(req.admin.id, 'cancel', 'incident', req.params.id, { note });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Vacaciones
router.get('/vacations', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [cond, args] = scopeSql(scope, 'e');
  const where = [cond, 'e.active = 1'];
  if (req.query.employee_id) { where.push('e.id = ?'); args.push(req.query.employee_id); }
  const [emps] = await pool.query(
    `SELECT e.id, e.employee_code, e.full_name, COALESCE(d.name, e.department) AS department, e.hired_on
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE ${where.join(' AND ')} ORDER BY e.full_name`, args);
  const today = todayLocal();
  const out = [];
  for (const e of emps) {
    const hired = e.hired_on ? dateOf(e.hired_on) : null;
    const bal = await vacationBalance({ id: e.id, hired_on: hired }, today);
    out.push({ employee: { id: e.id, code: e.employee_code, name: e.full_name, department: e.department, hired_on: hired }, ...bal });
  }
  res.json({ asOf: today, rows: out });
}));

// ------------------------------------------------------------------ Días festivos (art. 74)
router.get('/holidays', wrap(async (req, res) => {
  const year = Number(req.query.year) || Number(todayLocal().slice(0, 4));
  const [rows] = await pool.query('SELECT holiday_date, name, source, active FROM holidays WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date', [`${year}-01-01`, `${year}-12-31`]);
  res.json(rows.map((r) => ({ date: dateOf(r.holiday_date), name: r.name, source: r.source, active: !!r.active })));
}));
router.post('/holidays/generate', onlyAdmin, wrap(async (req, res) => {
  const year = Number(req.body && req.body.year);
  if (!(year >= 2020 && year <= 2100)) throw httpError(400, 'Año inválido');
  let n = 0;
  for (const h of L.mandatoryHolidays(year)) {
    const [r] = await pool.query('INSERT IGNORE INTO holidays (holiday_date, name, source) VALUES (?,?,?)', [h.date, h.name, `LFT ${h.ref}`]);
    n += r.affectedRows;
  }
  await audit(req.admin.id, 'generate', 'holidays', year, { added: n });
  res.json({ added: n });
}));
router.post('/holidays', onlyAdmin, wrap(async (req, res) => {
  const date = String(req.body.date || '');
  if (!DATE_RE.test(date)) throw httpError(400, 'Fecha inválida');
  await pool.query('INSERT INTO holidays (holiday_date, name, source) VALUES (?,?,?) ON DUPLICATE KEY UPDATE name = VALUES(name), active = 1',
    [date, str(req.body.name, 100, 'Nombre'), 'Captura manual']);
  await audit(req.admin.id, 'upsert', 'holiday', date, { name: req.body.name });
  res.status(201).json({ ok: true });
}));
router.delete('/holidays/:date', onlyAdmin, wrap(async (req, res) => {
  if (!DATE_RE.test(req.params.date)) throw httpError(400, 'Fecha inválida');
  await pool.query('DELETE FROM holidays WHERE holiday_date = ?', [req.params.date]);
  await audit(req.admin.id, 'delete', 'holiday', req.params.date);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Solicitudes de corrección
router.get('/corrections', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [cond, args] = scopeSql(scope, 'e');
  const where = [cond];
  if (req.query.status) { where.push('c.status = ?'); args.push(req.query.status); }
  const [rows] = await pool.query(
    `SELECT c.id, c.employee_id, e.employee_code, e.full_name, COALESCE(d.name, e.department) AS department,
            c.work_date, c.description, c.status, c.requested_at, c.decided_at, c.decision_note, u.username AS decided_by
       FROM correction_requests c JOIN employees e ON e.id = c.employee_id
       LEFT JOIN departments d ON d.id = e.department_id LEFT JOIN admins u ON u.id = c.decided_by
      WHERE ${where.join(' AND ')} ORDER BY (c.status = 'pendiente') DESC, c.requested_at DESC LIMIT 300`, args);
  const days = (await getSettings()).correctionDays;
  res.json(rows.map((r) => {
    const wd = dateOf(r.work_date);
    const reqDate = new Date(r.requested_at).toISOString().slice(0, 10);
    return { ...r, work_date: wd, requested_at: new Date(r.requested_at).toISOString(), late: reqDate > addDays(wd, days) };
  }));
}));
router.post('/corrections/:id/decide', canWriteHR, wrap(async (req, res) => {
  const status = req.body && req.body.status;
  if (!['atendida', 'rechazada'].includes(status)) throw httpError(400, 'Estado inválido');
  const [rows] = await pool.query('SELECT employee_id, status FROM correction_requests WHERE id = ?', [req.params.id]);
  if (!rows.length) throw httpError(404, 'Solicitud no encontrada');
  if (!(await employeeInScope(await scopeOf(req.admin), rows[0].employee_id))) throw httpError(403, 'Fuera de tu departamento');
  if (rows[0].status !== 'pendiente') throw httpError(409, 'La solicitud ya fue atendida');
  const note = str(req.body.note, 255, 'El texto de la respuesta');
  await pool.query('UPDATE correction_requests SET status = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(), decision_note = ? WHERE id = ?', [status, req.admin.id, note, req.params.id]);
  await audit(req.admin.id, status === 'atendida' ? 'resolve' : 'reject', 'correction', req.params.id, { note });
  res.json({ ok: true });
}));

module.exports = router;
