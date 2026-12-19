'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const { pool, audit } = require('../db');
const config = require('../config');
const { wrap, httpError, requireAuth, writeNeedsAdmin, onlyAdmin } = require('../middleware');
const { zonedToUtc, localParts } = require('../lib/tz');
const crypto = require('crypto');
const { insertPunch } = require('../services/punches');
const { scopeOf, scopeSql, employeeInScope } = require('../services/scope');

const router = express.Router();
router.use(requireAuth, writeNeedsAdmin);

const CURP_RE = /^[A-Z]{4}\d{6}[HMX][A-Z]{2}[A-Z]{3}[A-Z0-9]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const PUNCH_TYPES = ['ENTRADA', 'SALIDA_COMIDA', 'REGRESO_COMIDA', 'SALIDA'];
const str = (v, max, name, required = true) => {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw httpError(400, `${name} es obligatorio`);
  if (s.length > max) throw httpError(400, `${name} es demasiado largo`);
  return s || null;
};

// ------------------------------------------------------------------ Personas
router.get('/employees', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [cond, args] = scopeSql(scope, 'e');
  const [rows] = await pool.query(
    `SELECT e.id, e.employee_code, e.curp, e.full_name, e.department_id, COALESCE(d.name, e.department) AS department,
            e.job_title, e.hired_on, e.ended_on, e.active, e.registry_exempt, e.registry_exempt_reason,
            (e.pin_hash IS NOT NULL) AS has_pin,
            (SELECT s.name FROM employee_schedules es JOIN schedules s ON s.id = es.schedule_id
              WHERE es.employee_id = e.id AND es.valid_from <= CURDATE() AND (es.valid_to IS NULL OR es.valid_to >= CURDATE())
              ORDER BY es.valid_from DESC, es.id DESC LIMIT 1) AS schedule_name
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
      WHERE ${cond} ORDER BY e.active DESC, e.full_name`, args);
  res.json(rows);
}));

async function employeeBody(b) {
  const curp = str(b.curp, 18, 'CURP').toUpperCase();
  if (!CURP_RE.test(curp)) throw httpError(400, 'La CURP no tiene un formato válido');
  const hired = b.hired_on ? String(b.hired_on) : null;
  if (hired && !DATE_RE.test(hired)) throw httpError(400, 'Fecha de ingreso inválida');
  const ended = b.ended_on ? String(b.ended_on) : null;
  if (ended && !DATE_RE.test(ended)) throw httpError(400, 'Fecha de baja inválida');
  if (hired && ended && ended < hired) throw httpError(400, 'La baja es anterior al ingreso');
  let deptId = null; let deptName = null;
  if (b.department_id) {
    const [d] = await pool.query('SELECT id, name FROM departments WHERE id = ?', [b.department_id]);
    if (!d.length) throw httpError(400, 'Departamento inexistente');
    deptId = d[0].id; deptName = d[0].name;
  }
  const exempt = b.registry_exempt ? 1 : 0;
  const reason = exempt ? str(b.registry_exempt_reason, 255, 'El motivo de la exención del registro') : null;
  return {
    employee_code: str(b.employee_code, 30, 'Número de empleado'),
    curp,
    full_name: str(b.full_name, 150, 'Nombre'),
    department_id: deptId, department: deptName,
    job_title: str(b.job_title, 100, 'Puesto', false),
    hired_on: hired, ended_on: ended,
    registry_exempt: exempt, registry_exempt_reason: reason,
    active: b.active === undefined ? 1 : (b.active ? 1 : 0),
  };
}

const todayLocal = () => localParts(new Date(), config.tz).dateStr;

router.post('/employees', wrap(async (req, res) => {
  const e = await employeeBody(req.body);
  const [r] = await pool.query(
    `INSERT INTO employees (employee_code, curp, full_name, department_id, department, job_title, hired_on,
                            registry_exempt, registry_exempt_reason, active) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [e.employee_code, e.curp, e.full_name, e.department_id, e.department, e.job_title, e.hired_on,
      e.registry_exempt, e.registry_exempt_reason, e.active]);
  let scheduleId = req.body.schedule_id ? Number(req.body.schedule_id) : null;
  if (!scheduleId && e.department_id) { // horario predeterminado del departamento
    const [d] = await pool.query('SELECT default_schedule_id FROM departments WHERE id = ?', [e.department_id]);
    scheduleId = d[0] && d[0].default_schedule_id;
  }
  if (scheduleId) {
    await pool.query('INSERT INTO employee_schedules (employee_id, schedule_id, valid_from) VALUES (?,?,?)',
      [r.insertId, scheduleId, e.hired_on && e.hired_on > todayLocal() ? e.hired_on : todayLocal()]);
  }
  await audit(req.admin.id, 'create', 'employee', r.insertId, { code: e.employee_code, name: e.full_name });
  res.status(201).json({ id: r.insertId });
}));

router.put('/employees/:id', wrap(async (req, res) => {
  const e = await employeeBody(req.body);
  const endedOn = e.active ? null : (e.ended_on || todayLocal());
  const [r] = await pool.query(
    `UPDATE employees SET employee_code=?, curp=?, full_name=?, department_id=?, department=?, job_title=?, hired_on=?,
            ended_on=?, registry_exempt=?, registry_exempt_reason=?, active=? WHERE id=?`,
    [e.employee_code, e.curp, e.full_name, e.department_id, e.department, e.job_title, e.hired_on,
      endedOn, e.registry_exempt, e.registry_exempt_reason, e.active, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Persona no encontrada');
  await audit(req.admin.id, 'update', 'employee', req.params.id, { code: e.employee_code, active: e.active, department_id: e.department_id });
  res.json({ ok: true });
}));

// Las personas no se eliminan (hay checadas históricas y el registro se conserva 1 año tras la baja): se dan de baja.
router.delete('/employees/:id', wrap(async (req, res) => {
  await pool.query('UPDATE employees SET active = 0, ended_on = COALESCE(ended_on, ?) WHERE id = ?', [todayLocal(), req.params.id]);
  await audit(req.admin.id, 'deactivate', 'employee', req.params.id);
  res.json({ ok: true });
}));

// PIN de consulta: se genera aleatorio, se muestra una sola vez y se guarda cifrado.
router.post('/employees/:id/pin', wrap(async (req, res) => {
  const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const [r] = await pool.query(
    'UPDATE employees SET pin_hash = ?, pin_failed = 0, pin_locked_until = NULL WHERE id = ?',
    [await bcrypt.hash(pin, 10), req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Persona no encontrada');
  await audit(req.admin.id, 'reset_pin', 'employee', req.params.id);
  res.json({ pin });
}));
router.delete('/employees/:id/pin', wrap(async (req, res) => {
  await pool.query('UPDATE employees SET pin_hash = NULL, pin_failed = 0, pin_locked_until = NULL WHERE id = ?', [req.params.id]);
  await audit(req.admin.id, 'revoke_pin', 'employee', req.params.id);
  res.json({ ok: true });
}));

router.get('/employees/:id/schedules', wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT es.id, es.schedule_id, s.name, es.valid_from, es.valid_to
       FROM employee_schedules es JOIN schedules s ON s.id = es.schedule_id
      WHERE es.employee_id = ? ORDER BY es.valid_from DESC, es.id DESC`, [req.params.id]);
  res.json(rows);
}));

router.post('/employees/:id/schedules', wrap(async (req, res) => {
  const { schedule_id, valid_from, valid_to } = req.body || {};
  if (!schedule_id || !DATE_RE.test(String(valid_from || ''))) throw httpError(400, 'Horario y fecha de inicio son obligatorios');
  if (valid_to && !DATE_RE.test(String(valid_to))) throw httpError(400, 'Fecha final inválida');
  if (valid_to && valid_to < valid_from) throw httpError(400, 'La fecha final es anterior a la inicial');
  // Cerrar la vigencia del horario abierto anterior
  await pool.query(
    `UPDATE employee_schedules SET valid_to = DATE_SUB(?, INTERVAL 1 DAY)
      WHERE employee_id = ? AND valid_to IS NULL AND valid_from < ?`, [valid_from, req.params.id, valid_from]);
  const [r] = await pool.query(
    'INSERT INTO employee_schedules (employee_id, schedule_id, valid_from, valid_to) VALUES (?,?,?,?)',
    [req.params.id, schedule_id, valid_from, valid_to || null]);
  await audit(req.admin.id, 'assign_schedule', 'employee', req.params.id, { schedule_id, valid_from, valid_to });
  res.status(201).json({ id: r.insertId });
}));

router.delete('/employee-schedules/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM employee_schedules WHERE id = ?', [req.params.id]);
  await audit(req.admin.id, 'unassign_schedule', 'employee_schedule', req.params.id);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Horarios
router.get('/schedules', wrap(async (req, res) => {
  const [sch] = await pool.query('SELECT * FROM schedules ORDER BY active DESC, name');
  const [days] = await pool.query('SELECT schedule_id, weekday, start_time, end_time FROM schedule_days ORDER BY weekday');
  res.json(sch.map((s) => ({
    ...s,
    days: days.filter((d) => d.schedule_id === s.id).map((d) => ({
      weekday: d.weekday, start_time: String(d.start_time).slice(0, 5), end_time: String(d.end_time).slice(0, 5),
    })),
  })));
}));

function scheduleBody(b) {
  const shift = ['diurna', 'mixta', 'nocturna'].includes(b.shift_type) ? b.shift_type : null;
  if (!shift) throw httpError(400, 'Tipo de jornada inválido');
  const hasMeal = b.has_meal ? 1 : 0;
  const mealMin = hasMeal ? Math.max(0, parseInt(b.meal_minutes, 10) || 0) : 0;
  if (hasMeal && (mealMin < 1 || mealMin > 240)) throw httpError(400, 'Minutos de comida: entre 1 y 240');
  const days = Array.isArray(b.days) ? b.days : [];
  const seen = new Set();
  for (const d of days) {
    if (!(d.weekday >= 1 && d.weekday <= 7) || seen.has(d.weekday)) throw httpError(400, 'Días del horario inválidos');
    if (!TIME_RE.test(String(d.start_time)) || !TIME_RE.test(String(d.end_time))) throw httpError(400, 'Hora inválida (usa HH:MM)');
    seen.add(d.weekday);
  }
  return {
    name: str(b.name, 100, 'Nombre'), shift, hasMeal, mealMin,
    mealPaid: b.meal_paid ? 1 : 0,
    tol: Math.max(0, Math.min(120, parseInt(b.tolerance_minutes, 10) || 0)),
    active: b.active === undefined ? 1 : (b.active ? 1 : 0),
    days,
  };
}

async function writeDays(conn, scheduleId, days) {
  await conn.query('DELETE FROM schedule_days WHERE schedule_id = ?', [scheduleId]);
  for (const d of days) {
    await conn.query('INSERT INTO schedule_days (schedule_id, weekday, start_time, end_time) VALUES (?,?,?,?)',
      [scheduleId, d.weekday, d.start_time.length === 5 ? `${d.start_time}:00` : d.start_time,
        d.end_time.length === 5 ? `${d.end_time}:00` : d.end_time]);
  }
}

router.post('/schedules', wrap(async (req, res) => {
  const s = scheduleBody(req.body);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(
      `INSERT INTO schedules (name, shift_type, has_meal, meal_minutes, meal_paid, tolerance_minutes, active)
       VALUES (?,?,?,?,?,?,?)`, [s.name, s.shift, s.hasMeal, s.mealMin, s.mealPaid, s.tol, s.active]);
    await writeDays(conn, r.insertId, s.days);
    await conn.commit();
    await audit(req.admin.id, 'create', 'schedule', r.insertId, { name: s.name });
    res.status(201).json({ id: r.insertId });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

router.put('/schedules/:id', wrap(async (req, res) => {
  const s = scheduleBody(req.body);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(
      `UPDATE schedules SET name=?, shift_type=?, has_meal=?, meal_minutes=?, meal_paid=?, tolerance_minutes=?, active=?
        WHERE id=?`, [s.name, s.shift, s.hasMeal, s.mealMin, s.mealPaid, s.tol, s.active, req.params.id]);
    if (!r.affectedRows) throw httpError(404, 'Horario no encontrado');
    await writeDays(conn, req.params.id, s.days);
    await conn.commit();
    await audit(req.admin.id, 'update', 'schedule', req.params.id, { name: s.name });
    res.json({ ok: true });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

router.delete('/schedules/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM schedules WHERE id = ?', [req.params.id]); // falla (409) si está asignado
  await audit(req.admin.id, 'delete', 'schedule', req.params.id);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Checadas
router.get('/punches', wrap(async (req, res) => {
  const { employee_id, from, to, clock_id } = req.query;
  const scope = await scopeOf(req.admin);
  const [scopeCond, scopeArgs] = scopeSql(scope, 'e');
  const where = [scopeCond]; const args = [...scopeArgs];
  if (employee_id) { where.push('p.employee_id = ?'); args.push(employee_id); }
  if (clock_id) { where.push('p.clock_id = ?'); args.push(clock_id); }
  if (from && DATE_RE.test(from)) { where.push('p.punched_at >= ?'); args.push(zonedToUtc(from, '00:00:00', config.tz)); }
  if (to && DATE_RE.test(to)) {
    const [y, m, d] = to.split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    where.push('p.punched_at < ?'); args.push(zonedToUtc(next, '00:00:00', config.tz));
  }
  const [rows] = await pool.query(
    `SELECT p.id, p.employee_id, e.employee_code, e.full_name, p.punch_type, p.punched_at, p.source,
            p.photo_requested, (p.photo_path IS NOT NULL) AS has_photo, p.note, p.voided, p.voided_reason,
            a.username AS created_by, c.name AS clock_name
       FROM punches p JOIN employees e ON e.id = p.employee_id
       LEFT JOIN admins a ON a.id = p.created_by
       LEFT JOIN clocks c ON c.id = p.clock_id
      WHERE ${where.join(' AND ')}
      ORDER BY p.punched_at DESC, p.id DESC LIMIT 1000`, args);
  res.json(rows.map((r) => ({ ...r, punched_at: new Date(r.punched_at).toISOString() })));
}));

// Captura manual (olvido de checada, falla del equipo). Siempre con motivo; queda en bitácora.
router.post('/punches', wrap(async (req, res) => {
  const { employee_id, punch_type, local_datetime, reason } = req.body || {};
  if (!PUNCH_TYPES.includes(punch_type)) throw httpError(400, 'Tipo de checada inválido');
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/.exec(String(local_datetime || ''));
  if (!m) throw httpError(400, 'Fecha y hora inválidas');
  const why = str(reason, 255, 'El motivo');
  const [e] = await pool.query('SELECT id FROM employees WHERE id = ?', [employee_id]);
  if (!e.length) throw httpError(404, 'Persona no encontrada');
  const at = zonedToUtc(m[1], `${m[2]}:${m[3] || '00'}`, config.tz);
  if (at.getTime() > Date.now() + 5 * 60_000) throw httpError(400, 'No se puede capturar una checada futura');
  const id = await insertPunch({ employee_id, punch_type, punched_at: at, source: 'manual', note: why, created_by: req.admin.id });
  await audit(req.admin.id, 'manual_punch', 'punch', id, { employee_id, punch_type, at: at.toISOString(), reason: why });
  res.status(201).json({ id });
}));

router.post('/punches/:id/void', wrap(async (req, res) => {
  const why = str(req.body && req.body.reason, 255, 'El motivo');
  const [r] = await pool.query(
    'UPDATE punches SET voided=1, voided_reason=?, voided_by=?, voided_at=UTC_TIMESTAMP() WHERE id=? AND voided=0',
    [why, req.admin.id, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Checada no encontrada o ya anulada');
  await audit(req.admin.id, 'void_punch', 'punch', req.params.id, { reason: why });
  res.json({ ok: true });
}));

router.get('/punches/:id/photo', wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT photo_path, employee_id FROM punches WHERE id = ?', [req.params.id]);
  if (!rows.length || !rows[0].photo_path) throw httpError(404, 'Sin foto');
  if (!(await employeeInScope(await scopeOf(req.admin), rows[0].employee_id))) throw httpError(403, 'Fuera de tu departamento');
  const full = path.resolve(config.uploadDir, rows[0].photo_path);
  if (!full.startsWith(config.uploadDir + path.sep) || !fs.existsSync(full)) throw httpError(404, 'Foto no disponible');
  res.set('Cache-Control', 'private, max-age=3600');
  res.type('image/jpeg').sendFile(full);
}));

// ------------------------------------------------------------------ Parámetros legales y configuración
router.get('/legal-params', wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM legal_params ORDER BY year');
  res.json(rows);
}));

router.put('/legal-params/:year', onlyAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const n = (v, name, min, max) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < min || x > max) throw httpError(400, `${name} fuera de rango`);
    return x;
  };
  const year = n(req.params.year, 'Año', 2020, 2100);
  await pool.query(
    `INSERT INTO legal_params (year, weekly_max_hours, ot_double_weekly, ot_triple_weekly, ot_daily_max,
        daily_diurna, daily_mixta, daily_nocturna, daily_absolute_max, note)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE weekly_max_hours=VALUES(weekly_max_hours), ot_double_weekly=VALUES(ot_double_weekly),
        ot_triple_weekly=VALUES(ot_triple_weekly), ot_daily_max=VALUES(ot_daily_max), daily_diurna=VALUES(daily_diurna),
        daily_mixta=VALUES(daily_mixta), daily_nocturna=VALUES(daily_nocturna),
        daily_absolute_max=VALUES(daily_absolute_max), note=VALUES(note)`,
    [year, n(b.weekly_max_hours, 'Jornada semanal', 1, 100), n(b.ot_double_weekly, 'Extra dobles', 0, 60),
      n(b.ot_triple_weekly, 'Extra triples', 0, 60), n(b.ot_daily_max, 'Extra diarias', 0, 12),
      n(b.daily_diurna ?? 8, 'Jornada diurna', 1, 12), n(b.daily_mixta ?? 7.5, 'Jornada mixta', 1, 12),
      n(b.daily_nocturna ?? 7, 'Jornada nocturna', 1, 12), n(b.daily_absolute_max ?? 12, 'Máximo diario', 1, 24),
      str(b.note, 255, 'Nota', false)]);
  await audit(req.admin.id, 'update', 'legal_params', year, b);
  res.json({ ok: true });
}));

router.get('/settings', wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT `key`, `value`, description FROM settings ORDER BY `key`');
  res.json(rows);
}));

const SETTING_RULES = {
  photo_probability: (v) => { const x = Number(v); return x >= 0 && x <= 1; },
  min_gap_seconds: (v) => Number.isInteger(+v) && +v >= 0 && +v <= 3600,
  max_open_hours: (v) => +v >= 1 && +v <= 48,
  auto_deduct_meal: (v) => ['0', '1'].includes(String(v)),
  week_start: (v) => Number.isInteger(+v) && +v >= 1 && +v <= 7,
  photo_retention_days: (v) => Number.isInteger(+v) && +v >= 1 && +v <= 3650,
  company_name: (v) => String(v).trim().length > 0 && String(v).length <= 100,
  employer_name: (v) => String(v).length <= 150,
  employer_rfc: (v) => /^[A-Za-z0-9&Ññ -]{0,30}$/.test(String(v)),
  require_clock: (v) => ['0', '1'].includes(String(v)),
  correction_days: (v) => Number.isInteger(+v) && +v >= 1 && +v <= 60,
};

router.put('/settings', onlyAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  for (const [k, v] of Object.entries(b)) {
    if (!SETTING_RULES[k]) throw httpError(400, `Parámetro desconocido: ${k}`);
    if (!SETTING_RULES[k](v)) throw httpError(400, `Valor inválido para ${k}`);
  }
  for (const [k, v] of Object.entries(b)) {
    await pool.query('UPDATE settings SET `value` = ? WHERE `key` = ?', [String(v).trim(), k]);
  }
  await audit(req.admin.id, 'update', 'settings', null, b);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ Usuarios del panel
const ROLES = ['admin', 'viewer', 'manager'];
async function userDept(b, role) {
  if (role !== 'manager') return null;
  if (!b.department_id) throw httpError(400, 'El jefe de área necesita un departamento');
  const [d] = await pool.query('SELECT id FROM departments WHERE id = ?', [b.department_id]);
  if (!d.length) throw httpError(400, 'Departamento inexistente');
  return d[0].id;
}

router.get('/users', onlyAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT a.id, a.username, a.full_name, a.role, a.active, a.created_at, a.department_id, d.name AS department
       FROM admins a LEFT JOIN departments d ON d.id = a.department_id ORDER BY a.username`);
  res.json(rows);
}));

router.post('/users', onlyAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const username = str(b.username, 50, 'Usuario');
  if (!/^[a-zA-Z0-9._-]{3,50}$/.test(username)) throw httpError(400, 'Usuario: 3-50 letras, números, punto, guion');
  const pass = String(b.password || '');
  if (pass.length < 10) throw httpError(400, 'La contraseña debe tener al menos 10 caracteres');
  const role = ROLES.includes(b.role) ? b.role : 'admin';
  const dept = await userDept(b, role);
  const hash = await bcrypt.hash(pass, 11);
  const [r] = await pool.query('INSERT INTO admins (username, password_hash, full_name, role, department_id) VALUES (?,?,?,?,?)',
    [username, hash, str(b.full_name, 120, 'Nombre'), role, dept]);
  await audit(req.admin.id, 'create', 'admin', r.insertId, { username, role, department_id: dept });
  res.status(201).json({ id: r.insertId });
}));

router.put('/users/:id', onlyAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const role = ROLES.includes(b.role) ? b.role : 'admin';
  const active = b.active ? 1 : 0;
  if (Number(req.params.id) === req.admin.id && (!active || role !== 'admin')) {
    throw httpError(400, 'No puedes quitarte tu propio acceso de administrador');
  }
  const dept = await userDept(b, role);
  await pool.query('UPDATE admins SET full_name=?, role=?, active=?, department_id=? WHERE id=?',
    [str(b.full_name, 120, 'Nombre'), role, active, dept, req.params.id]);
  if (b.password) {
    if (String(b.password).length < 10) throw httpError(400, 'La contraseña debe tener al menos 10 caracteres');
    await pool.query('UPDATE admins SET password_hash=? WHERE id=?', [await bcrypt.hash(String(b.password), 11), req.params.id]);
  }
  await audit(req.admin.id, 'update', 'admin', req.params.id, { role, active, department_id: dept, password_changed: !!b.password });
  res.json({ ok: true });
}));

router.get('/audit', onlyAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT l.id, l.created_at, a.username, l.action, l.entity, l.entity_id, l.detail
       FROM audit_log l LEFT JOIN admins a ON a.id = l.admin_id ORDER BY l.id DESC LIMIT 300`);
  res.json(rows);
}));

module.exports = router;
