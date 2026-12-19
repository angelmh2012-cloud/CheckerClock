'use strict';
// Histórico de reportes gerenciales: cierres guardados e inalterables (con huella SHA-256) y su verificación.
const express = require('express');
const crypto = require('crypto');
const { pool, audit } = require('../db');
const config = require('../config');
const { wrap, httpError, requireAuth, onlyAdmin } = require('../middleware');
const R = require('../services/reportRows');
const { scopeOf } = require('../services/scope');
const { verifySeals } = require('../services/punches');
const { rowsToCsv, sheetsToXlsx } = require('../services/exporters');
const { zonedToUtc, addDays } = require('../lib/tz');

const router = express.Router();
router.use(requireAuth);

const KINDS = ['semanal', 'quincenal', 'mensual', 'personalizado'];
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');

const inScope = (scope, c) => scope === null || (c.department_id != null && scope.includes(c.department_id));

function listRow(r) {
  let total = null;
  try { total = JSON.parse(r.summary_json).total; } catch (e) { /* resumen ilegible */ }
  return {
    id: r.id, label: r.label, kind: r.kind, from_date: r.from_date, to_date: r.to_date, department_id: r.department_id,
    department: r.department || 'Toda la empresa', employees_n: r.employees_n, generated_at: new Date(r.generated_at).toISOString(),
    generated_by: r.generated_by_name, voided: !!r.voided, voided_reason: r.voided_reason, notes: r.notes, hash: r.data_hash, total,
  };
}
const SELECT = `SELECT c.id, c.label, c.kind, c.from_date, c.to_date, c.department_id, d.name AS department, c.employees_n,
                       c.summary_json, c.data_hash, c.notes, c.generated_at, a.username AS generated_by_name,
                       c.voided, c.voided_reason, c.voided_at
                  FROM report_closures c LEFT JOIN departments d ON d.id = c.department_id LEFT JOIN admins a ON a.id = c.generated_by`;

router.get('/', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [rows] = await pool.query(`${SELECT} ORDER BY c.to_date DESC, c.id DESC LIMIT 300`);
  res.json(rows.filter((r) => inScope(scope, r)).map(listRow));
}));

// Serie histórica para la gráfica de tendencia
router.get('/trend', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [rows] = await pool.query(`${SELECT} WHERE c.voided = 0 ORDER BY c.to_date DESC, c.id DESC LIMIT 36`);
  const dep = req.query.department_id ? Number(req.query.department_id) : null;
  res.json(rows.filter((r) => inScope(scope, r) && (dep ? r.department_id === dep : r.department_id == null))
    .map(listRow).reverse().map((r) => ({ id: r.id, label: r.label, to_date: r.to_date, total: r.total })));
}));

router.post('/', onlyAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const kind = KINDS.includes(b.kind) ? b.kind : 'personalizado';
  const { from, to } = b;
  const deptId = b.department_id ? Number(b.department_id) : null;
  let deptName = null;
  if (deptId) {
    const [d] = await pool.query('SELECT name FROM departments WHERE id = ?', [deptId]);
    if (!d.length) throw httpError(400, 'Departamento inexistente');
    deptName = d[0].name;
  }
  if (to >= R.todayLocal()) throw httpError(400, 'Solo se pueden cerrar periodos terminados (la fecha final debe ser anterior a hoy)');
  const [dup] = await pool.query(
    'SELECT id FROM report_closures WHERE voided = 0 AND from_date = ? AND to_date = ? AND department_id <=> ? LIMIT 1', [from, to, deptId]);
  if (dup.length) throw httpError(409, `Ya existe el cierre #${dup[0].id} de ese periodo. Anúlalo con motivo si necesitas generarlo de nuevo.`);

  const rep = await R.buildReport({ from, to, department_id: deptId, include_ended: true }, null);
  if (!rep.results.length) throw httpError(400, 'No hay personas en ese periodo y departamento');
  const labor = await R.laborCompliance(rep);
  const summary = R.summarize(rep, labor);
  const names = new Map(rep.results.map((r) => [r.employee.id, r.employee]));
  const y0 = Number(from.slice(0, 4)) - 1; const y1 = Number(to.slice(0, 4));
  const generatedAt = new Date().toISOString();
  const data = {
    version: 1,
    meta: {
      label: String(b.label || `${kind[0].toUpperCase()}${kind.slice(1)} ${from} a ${to}`).slice(0, 120), kind, from, to,
      department: deptName || 'Toda la empresa', generated_at: generatedAt, generated_by: req.admin.username, tz: config.tz,
      employer: { name: rep.settings.employerName || rep.settings.companyName, rfc: rep.settings.employerRfc || '' },
      calc: { weekStart: rep.settings.weekStart, autoDeductMeal: rep.settings.autoDeductMeal, maxOpenHours: rep.settings.maxOpenHours },
    },
    legal: rep.paramsRows.filter((p) => p.year >= y0 && p.year <= y1),
    summary,
    employees: rep.results.map((r) => ({ id: r.employee.id, code: r.employee.employee_code, name: r.employee.full_name, department: r.employee.department || '', totals: r.totals })),
    weekly: R.weeklyRows(rep),
    registry: R.registryRows(rep, labor, { includeExempt: true }),
    labor: labor.employees.map((l) => ({ ...l, code: names.get(l.employee_id).employee_code, name: names.get(l.employee_id).full_name })),
    holidays: labor.holidays,
  };
  const json = JSON.stringify(data);
  const [r] = await pool.query(
    `INSERT INTO report_closures (label, kind, from_date, to_date, department_id, employees_n, summary_json, data_json, data_hash, notes, generated_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [data.meta.label, kind, from, to, deptId, rep.results.length, JSON.stringify(summary), json, sha256(json),
      b.notes ? String(b.notes).slice(0, 255) : null, req.admin.id]);
  await audit(req.admin.id, 'create', 'closure', r.insertId, { from, to, department_id: deptId, hash: sha256(json) });
  res.status(201).json({ id: r.insertId, hash: sha256(json) });
}));

async function loadClosure(req) {
  const [rows] = await pool.query(`${SELECT.replace('c.summary_json,', 'c.summary_json, c.data_json,')} WHERE c.id = ?`, [req.params.id]);
  if (!rows.length) throw httpError(404, 'Cierre no encontrado');
  if (!inScope(await scopeOf(req.admin), rows[0])) throw httpError(403, 'Ese cierre está fuera de tu departamento');
  return rows[0];
}

router.get('/:id', wrap(async (req, res) => {
  const c = await loadClosure(req);
  res.json({ ...listRow(c), data: JSON.parse(c.data_json) });
}));

router.get('/:id/export', wrap(async (req, res) => {
  const c = await loadClosure(req);
  const data = JSON.parse(c.data_json);
  const base = `cierre_${c.id}_${c.from_date}_${c.to_date}`;
  const format = String(req.query.format || 'json');
  if (format === 'xlsx') {
    const buf = await sheetsToXlsx([['Resumen semanal', data.weekly], ['Registro de jornada', data.registry]]);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${base}.xlsx"`);
    return res.send(buf);
  }
  if (format === 'csv') {
    const rows = req.query.sheet === 'weekly' ? data.weekly : data.registry;
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${base}_${req.query.sheet === 'weekly' ? 'semanal' : 'registro'}.csv"`);
    return res.send(rowsToCsv(rows));
  }
  res.set('Content-Disposition', `attachment; filename="${base}.json"`);
  res.json({ huella_sha256: c.data_hash, ...data });
}));

// Verifica que el cierre no se haya alterado y lo compara contra el cálculo actual
router.post('/:id/verify', wrap(async (req, res) => {
  const c = await loadClosure(req);
  const computed = sha256(c.data_json);
  const data = JSON.parse(c.data_json);
  const fromUtc = zonedToUtc(c.from_date, '00:00:00', config.tz);
  const toUtc = zonedToUtc(addDays(c.to_date, 1), '00:00:00', config.tz);
  const seals = await verifySeals(fromUtc, toUtc);
  const live = await R.buildReport({ from: c.from_date, to: c.to_date, department_id: c.department_id, include_ended: true }, null);
  const stored = new Map(data.employees.map((e) => [e.id, e]));
  const drift = [];
  for (const r of live.results) {
    const s = stored.get(r.employee.id);
    if (!s) { drift.push({ employee: r.employee.full_name, field: 'persona', stored: 'no estaba en el cierre', live: 'aparece ahora' }); continue; }
    for (const [k, label] of [['workedMin', 'Minutos trabajados'], ['overtimeMin', 'Minutos extra'], ['lateMin', 'Minutos de retardo']]) {
      if (s.totals[k] !== r.totals[k]) drift.push({ employee: r.employee.full_name, field: label, stored: s.totals[k], live: r.totals[k] });
    }
  }
  await audit(req.admin.id, 'verify', 'closure', c.id, { hash_ok: computed === c.data_hash, drift: drift.length, tampered: seals.tampered.length });
  res.json({ hashOk: computed === c.data_hash, storedHash: c.data_hash, computedHash: computed, seals: { total: seals.total, ok: seals.ok, unsealed: seals.unsealed, tampered: seals.tampered.length }, drift });
}));

router.post('/:id/void', onlyAdmin, wrap(async (req, res) => {
  const reason = String(req.body && req.body.reason || '').trim();
  if (!reason || reason.length > 255) throw httpError(400, 'El motivo es obligatorio (máximo 255 caracteres)');
  const [r] = await pool.query('UPDATE report_closures SET voided = 1, voided_reason = ?, voided_by = ?, voided_at = UTC_TIMESTAMP() WHERE id = ? AND voided = 0', [reason, req.admin.id, req.params.id]);
  if (!r.affectedRows) throw httpError(404, 'Cierre no encontrado o ya anulado');
  await audit(req.admin.id, 'void', 'closure', req.params.id, { reason });
  res.json({ ok: true });
}));

module.exports = router;
