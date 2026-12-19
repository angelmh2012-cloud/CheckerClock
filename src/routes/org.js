'use strict';
// Organización: departamentos (con jerarquía) y relojes (puntos de checado).
const express = require('express');
const crypto = require('crypto');
const { pool, audit } = require('../db');
const { wrap, httpError, requireAuth, writeNeedsAdmin } = require('../middleware');
const { scopeOf, descendants } = require('../services/scope');
const { todayLocal } = require('../services/reportRows');

const router = express.Router();
router.use(requireAuth, writeNeedsAdmin);

const str = (v, max, name, required = true) => {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw httpError(400, `${name} es obligatorio`);
  if (s.length > max) throw httpError(400, `${name} es demasiado largo`);
  return s || null;
};

// ------------------------------------------------------------------ Departamentos
router.get('/departments', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [rows] = await pool.query(
    `SELECT d.id, d.code, d.name, d.parent_id, p.name AS parent_name, d.manager_employee_id, m.full_name AS manager_name,
            d.default_schedule_id, s.name AS default_schedule_name, d.active,
            (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.active = 1) AS employees_n
       FROM departments d
       LEFT JOIN departments p ON p.id = d.parent_id
       LEFT JOIN employees m ON m.id = d.manager_employee_id
       LEFT JOIN schedules s ON s.id = d.default_schedule_id
      ORDER BY d.name`);
  // Orden de árbol (padre, luego hijos) con profundidad para sangrar en la pantalla
  const kids = new Map();
  rows.forEach((r) => kids.set(r.parent_id, [...(kids.get(r.parent_id) || []), r]));
  const ordered = [];
  const walk = (parent, depth) => (kids.get(parent) || []).forEach((r) => { ordered.push({ ...r, depth }); walk(r.id, depth + 1); });
  walk(null, 0);
  const seen = new Set(ordered.map((r) => r.id)); // por si hubiera un ciclo heredado
  rows.filter((r) => !seen.has(r.id)).forEach((r) => ordered.push({ ...r, depth: 0 }));
  res.json(scope === null ? ordered : ordered.filter((r) => scope.includes(r.id)));
}));

async function departmentBody(b, selfId) {
  const code = str(b.code, 20, 'Clave').toUpperCase();
  if (!/^[A-Z0-9_-]{2,20}$/.test(code)) throw httpError(400, 'Clave: 2-20 letras mayúsculas, números, guion o guion bajo');
  const out = {
    code, name: str(b.name, 100, 'Nombre'), parent_id: null, manager_employee_id: null, default_schedule_id: null,
    active: b.active === undefined ? 1 : (b.active ? 1 : 0),
  };
  if (b.parent_id) {
    const pid = Number(b.parent_id);
    const [p] = await pool.query('SELECT id FROM departments WHERE id = ?', [pid]);
    if (!p.length) throw httpError(400, 'El departamento padre no existe');
    if (selfId && (await descendants(selfId)).includes(pid)) throw httpError(400, 'Un departamento no puede depender de sí mismo ni de uno de sus subdepartamentos');
    out.parent_id = pid;
  }
  if (b.manager_employee_id) {
    const [m] = await pool.query('SELECT id FROM employees WHERE id = ? AND active = 1', [b.manager_employee_id]);
    if (!m.length) throw httpError(400, 'El responsable debe ser una persona activa');
    out.manager_employee_id = m[0].id;
  }
  if (b.default_schedule_id) {
    const [s] = await pool.query('SELECT id FROM schedules WHERE id = ? AND active = 1', [b.default_schedule_id]);
    if (!s.length) throw httpError(400, 'El horario predeterminado debe estar activo');
    out.default_schedule_id = s[0].id;
  }
  return out;
}

router.post('/departments', wrap(async (req, res) => {
  const d = await departmentBody(req.body || {}, null);
  const [r] = await pool.query(
    'INSERT INTO departments (code, name, parent_id, manager_employee_id, default_schedule_id, active) VALUES (?,?,?,?,?,?)',
    [d.code, d.name, d.parent_id, d.manager_employee_id, d.default_schedule_id, d.active]);
  await audit(req.admin.id, 'create', 'department', r.insertId, { code: d.code, name: d.name });
  res.status(201).json({ id: r.insertId });
}));

router.put('/departments/:id', wrap(async (req, res) => {
  const d = await departmentBody(req.body || {}, Number(req.params.id));
  const [r] = await pool.query(
    'UPDATE departments SET code=?, name=?, parent_id=?, manager_employee_id=?, default_schedule_id=?, active=? WHERE id=?',
    [d.code, d.name, d.parent_id, d.manager_employee_id, d.default_schedule_id, d.active, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Departamento no encontrado');
  // El nombre del departamento se replica en employees.department (texto) para reportes históricos
  await pool.query('UPDATE employees SET department = ? WHERE department_id = ?', [d.name, req.params.id]);
  await audit(req.admin.id, 'update', 'department', req.params.id, { code: d.code, name: d.name, active: d.active });
  res.json({ ok: true });
}));

router.delete('/departments/:id', wrap(async (req, res) => {
  const [n] = await pool.query('SELECT (SELECT COUNT(*) FROM employees WHERE department_id = ?) AS people, (SELECT COUNT(*) FROM departments WHERE parent_id = ?) AS kids', [req.params.id, req.params.id]);
  if (n[0].people) throw httpError(409, 'Tiene personas asignadas: reasígnalas o desactiva el departamento');
  if (n[0].kids) throw httpError(409, 'Tiene subdepartamentos: muévelos o desactiva el departamento');
  await pool.query('UPDATE admins SET department_id = NULL WHERE department_id = ?', [req.params.id]);
  await pool.query('UPDATE clocks SET department_id = NULL WHERE department_id = ?', [req.params.id]);
  const [r] = await pool.query('DELETE FROM departments WHERE id = ?', [req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Departamento no encontrado');
  await audit(req.admin.id, 'delete', 'department', req.params.id);
  res.json({ ok: true });
}));

// Asigna el horario predeterminado a las personas activas del departamento que aún no tienen ninguno
router.post('/departments/:id/apply-default-schedule', wrap(async (req, res) => {
  const [d] = await pool.query('SELECT default_schedule_id FROM departments WHERE id = ?', [req.params.id]);
  if (!d.length) throw httpError(404, 'Departamento no encontrado');
  if (!d[0].default_schedule_id) throw httpError(400, 'El departamento no tiene horario predeterminado');
  const [r] = await pool.query(
    `INSERT INTO employee_schedules (employee_id, schedule_id, valid_from)
     SELECT e.id, ?, ? FROM employees e
      WHERE e.department_id = ? AND e.active = 1
        AND NOT EXISTS (SELECT 1 FROM employee_schedules es WHERE es.employee_id = e.id)`,
    [d[0].default_schedule_id, todayLocal(), req.params.id]);
  await audit(req.admin.id, 'apply_default_schedule', 'department', req.params.id, { assigned: r.affectedRows });
  res.json({ assigned: r.affectedRows });
}));

// ------------------------------------------------------------------ Relojes (puntos de checado)
const newToken = () => crypto.randomBytes(24).toString('base64url'); // 32 caracteres
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');

router.get('/clocks', wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT c.id, c.code, c.name, c.location, c.department_id, d.name AS department, c.token_hint, c.active,
            c.last_seen_at, c.last_ip, c.created_at,
            (SELECT COUNT(*) FROM punches p WHERE p.clock_id = c.id AND p.punched_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)) AS punches_7d,
            (SELECT COUNT(*) FROM punches p WHERE p.clock_id = c.id) AS punches_total
       FROM clocks c LEFT JOIN departments d ON d.id = c.department_id ORDER BY c.active DESC, c.name`);
  res.json(rows.map((r) => ({
    ...r, last_seen_at: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
    online: !!r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < 5 * 60_000,
  })));
}));

async function clockBody(b) {
  let dept = null;
  if (b.department_id) {
    const [d] = await pool.query('SELECT id FROM departments WHERE id = ?', [b.department_id]);
    if (!d.length) throw httpError(400, 'Departamento inexistente');
    dept = d[0].id;
  }
  return { name: str(b.name, 100, 'Nombre'), location: str(b.location, 150, 'Ubicación', false), department_id: dept, active: b.active === undefined ? 1 : (b.active ? 1 : 0) };
}

router.post('/clocks', wrap(async (req, res) => {
  const c = await clockBody(req.body || {});
  let code = str(req.body.code, 30, 'Clave', false);
  if (!code) { const [n] = await pool.query('SELECT COALESCE(MAX(id),0)+1 AS n FROM clocks'); code = `R-${String(n[0].n).padStart(2, '0')}`; }
  const token = newToken();
  const [r] = await pool.query(
    'INSERT INTO clocks (code, name, location, department_id, token_hash, token_hint, active) VALUES (?,?,?,?,?,?,?)',
    [code.toUpperCase(), c.name, c.location, c.department_id, sha256(token), token.slice(-6), c.active]);
  await audit(req.admin.id, 'create', 'clock', r.insertId, { code, name: c.name });
  res.status(201).json({ id: r.insertId, token }); // la clave solo se muestra ahora
}));

router.put('/clocks/:id', wrap(async (req, res) => {
  const c = await clockBody(req.body || {});
  const [r] = await pool.query('UPDATE clocks SET name=?, location=?, department_id=?, active=? WHERE id=?',
    [c.name, c.location, c.department_id, c.active, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Reloj no encontrado');
  await audit(req.admin.id, 'update', 'clock', req.params.id, { name: c.name, active: c.active });
  res.json({ ok: true });
}));

// Genera una clave nueva: el dispositivo anterior deja de funcionar hasta que se active con la nueva
router.post('/clocks/:id/rotate-token', wrap(async (req, res) => {
  const token = newToken();
  const [r] = await pool.query('UPDATE clocks SET token_hash = ?, token_hint = ? WHERE id = ?', [sha256(token), token.slice(-6), req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Reloj no encontrado');
  await audit(req.admin.id, 'rotate_token', 'clock', req.params.id);
  res.json({ token });
}));

router.delete('/clocks/:id', wrap(async (req, res) => {
  const [n] = await pool.query('SELECT COUNT(*) AS n FROM punches WHERE clock_id = ?', [req.params.id]);
  if (n[0].n) throw httpError(409, 'Este reloj ya tiene checadas: desactívalo en lugar de eliminarlo');
  await pool.query('DELETE FROM clocks WHERE id = ?', [req.params.id]);
  await audit(req.admin.id, 'delete', 'clock', req.params.id);
  res.json({ ok: true });
}));

module.exports = router;
