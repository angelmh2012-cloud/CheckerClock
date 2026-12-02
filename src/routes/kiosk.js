'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { pool } = require('../db');
const config = require('../config');
const { wrap, httpError, rateLimit } = require('../middleware');
const { getSettings, loadScheduleResolver } = require('../services/data');
const { nextAllowed } = require('../lib/hours');
const { localParts } = require('../lib/tz');

const router = express.Router();

const CURP_RE = /^[A-Z]{4}\d{6}[HMX][A-Z]{2}[A-Z]{3}[A-Z0-9]\d$/;
const LABELS = {
  ENTRADA: 'Registrar ENTRADA',
  SALIDA_COMIDA: 'Salir a COMER',
  REGRESO_COMIDA: 'Regresar de COMER',
  SALIDA: 'Registrar SALIDA',
};

const limiter = rateLimit({ windowMs: 60_000, max: 40, key: 'kiosk' });
router.use(limiter);

router.get('/clock', wrap(async (req, res) => {
  const s = await getSettings();
  res.json({ now: new Date().toISOString(), tz: config.tz, company: s.companyName, photoRetentionDays: s.photoRetentionDays });
}));

/** Estado actual de la persona: última checada y si ya tomó comida en la sesión abierta. */
async function currentState(employeeId) {
  const [rows] = await pool.query(
    `SELECT id, punch_type, punched_at FROM punches
      WHERE employee_id = ? AND voided = 0 ORDER BY punched_at DESC, id DESC LIMIT 1`, [employeeId]);
  if (!rows.length) return { last: null, mealTaken: false };
  const last = { id: rows[0].id, type: rows[0].punch_type, at: new Date(rows[0].punched_at) };
  let mealTaken = false;
  if (last.type !== 'SALIDA') {
    const [m] = await pool.query(
      `SELECT COUNT(*) AS n FROM punches
        WHERE employee_id = ? AND voided = 0 AND punch_type = 'SALIDA_COMIDA'
          AND punched_at >= (SELECT MAX(punched_at) FROM punches
                              WHERE employee_id = ? AND voided = 0 AND punch_type = 'ENTRADA')`,
      [employeeId, employeeId]);
    mealTaken = m[0].n > 0;
  }
  return { last, mealTaken };
}

async function allowedFor(employee, settings) {
  const { last, mealTaken } = await currentState(employee.id);
  const now = new Date();
  const resolver = await loadScheduleResolver(employee.id);
  const today = localParts(now, config.tz).dateStr;
  // Para un turno nocturno la comida se decide con el horario del día de la entrada.
  const dateForSchedule = last && last.type !== 'SALIDA' ? localParts(last.at, config.tz).dateStr : today;
  const sch = resolver(dateForSchedule);
  const r = nextAllowed({
    lastPunch: last, schedule: sch ? sch.schedule : null, now,
    maxOpenHours: settings.maxOpenHours, mealTakenInSession: mealTaken,
  });
  return { ...r, last };
}

router.post('/lookup', wrap(async (req, res) => {
  const curp = String(req.body.curp || '').trim().toUpperCase();
  if (!CURP_RE.test(curp)) throw httpError(400, 'La CURP no tiene un formato válido (18 caracteres).');
  const [rows] = await pool.query(
    'SELECT id, employee_code, full_name FROM employees WHERE curp = ? AND active = 1', [curp]);
  if (!rows.length) throw httpError(404, 'CURP no registrada o persona inactiva.');
  const emp = rows[0];
  const settings = await getSettings();
  const st = await allowedFor(emp, settings);
  const photoRequired = crypto.randomInt(0, 1_000_000) < settings.photoProbability * 1_000_000;
  const challenge = jwt.sign(
    { kind: 'kiosk', eid: emp.id, allowed: st.allowed, photo: photoRequired }, config.jwtSecret, { expiresIn: '3m' });
  res.json({
    employee: { name: emp.full_name, code: emp.employee_code },
    allowed: st.allowed.map((t) => ({ type: t, label: LABELS[t] })),
    stale: st.stale,
    last: st.last ? { type: st.last.type, at: st.last.at.toISOString() } : null,
    photoRequired,
    challenge,
  });
}));

function savePhoto(dataUrl, employeeId) {
  const m = /^data:image\/jpe?g;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw httpError(400, 'La foto no es válida. Intenta de nuevo.');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 1000 || buf.length > 2_000_000) throw httpError(400, 'La foto no es válida o es demasiado grande.');
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) throw httpError(400, 'La foto debe ser JPEG.');
  const now = new Date();
  const rel = path.join('photos', String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'));
  const dir = path.join(config.uploadDir, rel);
  fs.mkdirSync(dir, { recursive: true });
  const file = `${employeeId}-${now.getTime()}-${crypto.randomBytes(4).toString('hex')}.jpg`;
  fs.writeFileSync(path.join(dir, file), buf, { mode: 0o640 });
  return path.join(rel, file).replace(/\\/g, '/');
}

router.post('/punch', wrap(async (req, res) => {
  const { challenge, type, photo } = req.body || {};
  let claims;
  try { claims = jwt.verify(String(challenge || ''), config.jwtSecret); } catch (e) {
    throw httpError(400, 'La sesión de checada expiró. Captura tu CURP de nuevo.');
  }
  if (claims.kind !== 'kiosk') throw httpError(400, 'Solicitud inválida.');
  if (!claims.allowed.includes(type)) throw httpError(400, 'Esa checada no está permitida.');

  const [rows] = await pool.query('SELECT id, full_name FROM employees WHERE id = ? AND active = 1', [claims.eid]);
  if (!rows.length) throw httpError(404, 'Persona no encontrada.');
  const emp = rows[0];
  const settings = await getSettings();

  // Revalidar contra el estado actual (evita doble checada y reutilizar el desafío)
  const st = await allowedFor(emp, settings);
  if (!st.allowed.includes(type)) throw httpError(409, 'Ya registraste esa checada. Revisa tu siguiente acción.');
  if (st.last && Date.now() - st.last.at.getTime() < settings.minGapSeconds * 1000) {
    throw httpError(429, `Espera ${settings.minGapSeconds} segundos entre checadas.`);
  }

  let photoPath = null;
  if (claims.photo) {
    if (!photo) throw httpError(400, 'Se requiere tu foto de verificación para esta checada.');
    photoPath = savePhoto(photo, emp.id);
  } else if (photo) {
    photoPath = savePhoto(photo, emp.id);
  }

  const at = new Date();
  const [ins] = await pool.query(
    `INSERT INTO punches (employee_id, punch_type, punched_at, source, photo_requested, photo_path, ip_address)
     VALUES (?,?,?,?,?,?,?)`,
    [emp.id, type, at, 'kiosko', claims.photo ? 1 : 0, photoPath, (req.ip || '').slice(0, 45)]);
  res.json({ ok: true, id: ins.insertId, name: emp.full_name, type, label: LABELS[type], at: at.toISOString() });
}));

module.exports = router;
