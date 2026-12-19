'use strict';
const express = require('express');
const { pool } = require('../db');
const { wrap, httpError, requireAuth } = require('../middleware');
const R = require('../services/reportRows');
const { scopeOf, scopeSql, employeeInScope } = require('../services/scope');
const { rowsToCsv, sheetsToXlsx } = require('../services/exporters');

const router = express.Router();
router.use(requireAuth);

async function scopedQuery(req) {
  const scope = await scopeOf(req.admin);
  const q = { ...req.query };
  if (q.employee_id && !(await employeeInScope(scope, q.employee_id))) throw httpError(403, 'Esa persona está fuera de tu departamento');
  return { scope, q };
}

router.get('/hours', wrap(async (req, res) => {
  const { scope, q } = await scopedQuery(req);
  const rep = await R.buildReport(q, scope);
  const format = String(q.format || 'json');
  const stamp = `${rep.from}_${rep.to}`;

  if (format === 'xlsx') {
    const buf = await sheetsToXlsx([['Resumen semanal', R.weeklyRows(rep)], ['Detalle diario', R.dailyRows(rep)]]);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="horas_${stamp}.xlsx"`);
    return res.send(buf);
  }
  if (format === 'csv') {
    const daily = q.sheet === 'daily';
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="horas_${daily ? 'diario' : 'semanal'}_${stamp}.csv"`);
    return res.send(rowsToCsv(daily ? R.dailyRows(rep) : R.weeklyRows(rep)));
  }
  const { settings, paramsRows, ...out } = rep; // eslint-disable-line no-unused-vars
  res.json(out);
}));

// Cumplimiento de descansos, domingos, festivos y faltas del periodo
router.get('/labor', wrap(async (req, res) => {
  const { scope, q } = await scopedQuery(req);
  const rep = await R.buildReport(q, scope);
  const labor = await R.laborCompliance(rep);
  const names = new Map(rep.results.map((r) => [r.employee.id, r.employee]));
  res.json({
    from: rep.from, to: rep.to, holidays: labor.holidays,
    summary: R.summarize(rep, labor),
    employees: labor.employees.map((l) => ({ ...l, employee: { id: l.employee_id, code: names.get(l.employee_id).employee_code, name: names.get(l.employee_id).full_name, department: names.get(l.employee_id).department } })),
  });
}));

// Registro electrónico de jornada con los datos que pide el art. 132 fr. XXXIV (JSON o CSV)
router.get('/registry', wrap(async (req, res) => {
  const { scope, q } = await scopedQuery(req);
  const rep = await R.buildReport(q, scope);
  const labor = await R.laborCompliance(rep);
  const rows = R.registryRows(rep, labor, { includeExempt: q.include_exempt === '1' });
  const stamp = `${rep.from}_${rep.to}`;
  if (q.format === 'csv') {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="registro_jornada_${stamp}.csv"`);
    return res.send(rowsToCsv(rows));
  }
  if (q.format === 'json') {
    res.set('Content-Disposition', `attachment; filename="registro_jornada_${stamp}.json"`);
  }
  res.json({
    generado: new Date().toISOString(), periodo: { desde: rep.from, hasta: rep.to },
    patron: { nombre: rep.settings.employerName || rep.settings.companyName, rfc: rep.settings.employerRfc || '' },
    fundamento: 'Ley Federal del Trabajo, art. 132 fracción XXXIV', registros: rows,
  });
}));

// Quién está dentro ahora (última checada de cada persona activa dentro del alcance)
router.get('/status', wrap(async (req, res) => {
  const scope = await scopeOf(req.admin);
  const [cond, args] = scopeSql(scope, 'e');
  const [rows] = await pool.query(
    `SELECT e.id, e.employee_code, e.full_name, COALESCE(d.name, e.department) AS department, p.punch_type, p.punched_at
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN punches p ON p.id = (SELECT p2.id FROM punches p2
                                       WHERE p2.employee_id = e.id AND p2.voided = 0
                                       ORDER BY p2.punched_at DESC, p2.id DESC LIMIT 1)
      WHERE e.active = 1 AND ${cond} ORDER BY e.full_name`, args);
  res.json(rows.map((r) => ({
    ...r, punched_at: r.punched_at ? new Date(r.punched_at).toISOString() : null,
    state: !r.punch_type || r.punch_type === 'SALIDA' ? 'fuera' : r.punch_type === 'SALIDA_COMIDA' ? 'comiendo' : 'dentro',
  })));
}));

module.exports = router;
