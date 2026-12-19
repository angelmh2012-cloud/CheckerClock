'use strict';
const express = require('express');
const writeXlsx = require('write-excel-file/node');
const { pool } = require('../db');
const config = require('../config');
const { wrap, httpError, requireAuth } = require('../middleware');
const { computeRange, getSettings, getLegalRows } = require('../services/data');
const { localParts } = require('../lib/tz');

const router = express.Router();
router.use(requireAuth);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAYS = ['', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const hrs = (min) => Math.round((min / 60) * 100) / 100;
const hhmm = (d) => {
  if (!d) return '';
  const p = localParts(new Date(d), config.tz);
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
};
const STATUS = { ok: 'Cumple', advertencia: 'Advertencia', incumple: 'No cumple' };

async function buildReport(q) {
  const { from, to, employee_id } = q;
  if (!DATE_RE.test(String(from || '')) || !DATE_RE.test(String(to || ''))) throw httpError(400, 'Indica fechas (from, to) en formato AAAA-MM-DD');
  if (to < from) throw httpError(400, 'La fecha final es anterior a la inicial');
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);
  if ((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000 > 100) throw httpError(400, 'El rango máximo es de 100 días');

  const [emps] = employee_id
    ? await pool.query('SELECT id, employee_code, full_name, department FROM employees WHERE id = ?', [employee_id])
    : await pool.query('SELECT id, employee_code, full_name, department FROM employees WHERE active = 1 ORDER BY full_name');
  const ctx = { settings: await getSettings(), paramsRows: await getLegalRows() };
  const results = [];
  for (const e of emps) results.push(await computeRange(e, from, to, ctx));
  return { from, to, results };
}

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

function dailyRows(rep) {
  const rows = [];
  for (const r of rep.results) {
    for (const w of r.weeks) {
      for (const d of w.days) {
        const ss = d.sessions;
        rows.push({
          'No. empleado': r.employee.employee_code, 'Nombre': r.employee.full_name,
          'Fecha': d.date, 'Día': DAYS[d.weekday],
          'Entrada': ss.map((s) => hhmm(s.start)).join(' / '),
          'Salida': ss.map((s) => (s.end ? hhmm(s.end) + (localParts(new Date(s.end), config.tz).dateStr !== d.date ? ' (+1)' : '') : '—')).join(' / '),
          'Comida (min)': ss.reduce((a, s) => a + s.mealMin, 0),
          'Horas trabajadas': hrs(d.workedMin), 'Horas ordinarias': hrs(d.ordinaryMin), 'Horas extra (diarias)': hrs(d.overtimeMin),
          'Retardo (min)': d.lateMin, 'Salida anticipada (min)': d.earlyMin,
          'Horario': ss[0] ? ss[0].scheduleName || '' : '',
          'Observaciones': [...d.flags, ...ss.flatMap((s) => s.flags)].join(' | '),
        });
      }
    }
  }
  return rows;
}

router.get('/hours', wrap(async (req, res) => {
  const rep = await buildReport(req.query);
  const format = String(req.query.format || 'json');
  const stamp = `${rep.from}_${rep.to}`;

  if (format === 'xlsx') {
    const sheets = [['Resumen semanal', weeklyRows(rep)], ['Detalle diario', dailyRows(rep)]].map(([name, rows]) => {
      const cols = rows.length ? Object.keys(rows[0]) : ['Sin datos en el rango'];
      const head = cols.map((c) => ({ value: c, type: String, fontWeight: 'bold', textColor: '#FFFFFF', backgroundColor: '#1F2937' }));
      // Los valores se escriben con tipo explícito (texto o número): nunca se interpretan como fórmulas.
      const body = rows.map((r) => cols.map((c) => {
        const v = r[c];
        if (v == null || v === '') return null;
        return typeof v === 'number' && Number.isFinite(v) ? { value: v, type: Number } : { value: String(v), type: String };
      }));
      return {
        sheet: name,
        data: [head, ...body],
        columns: cols.map((c) => ({ width: Math.max(14, Math.min(60, c.length + 4)) })),
        stickyRowsCount: 1,
        ...(rows.length ? { autoFilter: { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: cols.length } } } : {}),
      };
    });
    const buf = await writeXlsx(sheets).toBuffer();
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="horas_${stamp}.xlsx"`);
    return res.send(buf);
  }

  if (format === 'csv') {
    const rows = req.query.sheet === 'daily' ? dailyRows(rep) : weeklyRows(rep);
    const cols = rows.length ? Object.keys(rows[0]) : ['Sin datos'];
    const esc = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s) && isNaN(Number(s))) s = `'${s}`; // evita inyección de fórmulas en Excel
      return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\r\n');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="horas_${req.query.sheet === 'daily' ? 'diario' : 'semanal'}_${stamp}.csv"`);
    return res.send(csv);
  }

  res.json(rep);
}));

// Quién está dentro ahora (última checada de cada persona activa)
router.get('/status', wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT e.id, e.employee_code, e.full_name, e.department, p.punch_type, p.punched_at
       FROM employees e
       LEFT JOIN punches p ON p.id = (SELECT p2.id FROM punches p2
                                       WHERE p2.employee_id = e.id AND p2.voided = 0
                                       ORDER BY p2.punched_at DESC, p2.id DESC LIMIT 1)
      WHERE e.active = 1 ORDER BY e.full_name`);
  res.json(rows.map((r) => ({
    ...r, punched_at: r.punched_at ? new Date(r.punched_at).toISOString() : null,
    state: !r.punch_type || r.punch_type === 'SALIDA' ? 'fuera' : r.punch_type === 'SALIDA_COMIDA' ? 'comiendo' : 'dentro',
  })));
}));

module.exports = router;
