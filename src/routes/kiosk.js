'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const config = require('../config');
const { wrap, httpError, rateLimit } = require('../middleware');
const { getSettings, loadScheduleResolver } = require('../services/data');
const { nextAllowed } = require('../lib/hours');
const { localParts, addDays } = require('../lib/tz');
const { insertPunch } = require('../services/punches');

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

// Identificación del reloj (punto de checado) por su clave en la cabecera X-Clock-Token.
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
const lastSeenWrite = new Map();
router.use(wrap(async (req, res, next) => {
  req.clock = null;
  const token = req.get('x-clock-token');
  if (token && /^[A-Za-z0-9_-]{20,64}$/.test(token)) {
    const [rows] = await pool.query('SELECT id, name, location FROM clocks WHERE token_hash = ? AND active = 1', [sha256(token)]);
    if (rows[0]) {
      req.clock = rows[0];
      const last = lastSeenWrite.get(rows[0].id) || 0;
      if (Date.now() - last > 60_000) { // no escribir en cada petición
        lastSeenWrite.set(rows[0].id, Date.now());
        pool.query('UPDATE clocks SET last_seen_at = UTC_TIMESTAMP(), last_ip = ? WHERE id = ?', [(req.ip || '').slice(0, 45), rows[0].id]).catch(() => {});
      }
    }
  }
  next();
}));
const needClock = (settings, req) => {
  if (settings.requireClock && !req.clock) {
    throw httpError(403, 'Este dispositivo no está autorizado como reloj. Pide al administrador su enlace de activación.');
  }
};

router.get('/clock', wrap(async (req, res) => {
  const s = await getSettings();
  res.json({
    now: new Date().toISOString(), tz: config.tz, company: s.companyName, photoRetentionDays: s.photoRetentionDays,
    clock: req.clock ? { name: req.clock.name, location: req.clock.location } : null,
    authorized: !s.requireClock || !!req.clock, correctionDays: s.correctionDays,
  });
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
  needClock(settings, req);
  const st = await allowedFor(emp, settings);
  const photoRequired = crypto.randomInt(0, 1_000_000) < settings.photoProbability * 1_000_000;
  const challenge = jwt.sign(
    { kind: 'kiosk', eid: emp.id, allowed: st.allowed, photo: photoRequired, cid: req.clock ? req.clock.id : null }, config.jwtSecret, { expiresIn: '3m' });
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
  needClock(settings, req);
  if ((claims.cid || null) !== (req.clock ? req.clock.id : null)) throw httpError(400, 'La sesión de checada no corresponde a este reloj. Captura tu CURP de nuevo.');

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
  const id = await insertPunch({
    employee_id: emp.id, punch_type: type, punched_at: at, source: 'kiosko', photo_requested: claims.photo,
    photo_path: photoPath, ip_address: (req.ip || '').slice(0, 45), clock_id: req.clock ? req.clock.id : null,
  });
  res.json({ ok: true, id, name: emp.full_name, clock: req.clock ? req.clock.name : null, type, label: LABELS[type], at: at.toISOString() });
}));

// ------------------------------------------------------------------ Consulta de registros y correcciones
// La persona consulta sus propias checadas con CURP + PIN (art. 132 fr. XXXIV: acceso al registro y solicitud de corrección).
const pinLimiter = rateLimit({ windowMs: 15 * 60_000, max: 25, key: 'pin', message: 'Demasiados intentos. Intenta en unos minutos.' });
const PIN_MSG = 'CURP o PIN incorrectos.';

router.post('/my-records', pinLimiter, wrap(async (req, res) => {
  const curp = String(req.body.curp || '').trim().toUpperCase();
  const pin = String(req.body.pin || '').trim();
  if (!CURP_RE.test(curp) || !/^\d{6}$/.test(pin)) throw httpError(400, PIN_MSG);
  const [rows] = await pool.query(
    'SELECT id, employee_code, full_name, pin_hash, pin_failed, pin_locked_until FROM employees WHERE curp = ? AND active = 1', [curp]);
  const e = rows[0];
  if (e && e.pin_locked_until && new Date(e.pin_locked_until).getTime() > Date.now()) {
    throw httpError(429, 'PIN bloqueado por intentos fallidos. Intenta en 15 minutos o pide un PIN nuevo al administrador.');
  }
  const ok = await bcrypt.compare(pin, e && e.pin_hash ? e.pin_hash : '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidi');
  if (!e || !e.pin_hash || !ok) {
    if (e && e.pin_hash) {
      const failed = e.pin_failed + 1;
      if (failed >= 5) await pool.query('UPDATE employees SET pin_failed = 0, pin_locked_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE) WHERE id = ?', [e.id]);
      else await pool.query('UPDATE employees SET pin_failed = ? WHERE id = ?', [failed, e.id]);
    }
    throw httpError(401, PIN_MSG);
  }
  await pool.query('UPDATE employees SET pin_failed = 0, pin_locked_until = NULL WHERE id = ?', [e.id]);
  const settings = await getSettings();
  const [p] = await pool.query(
    `SELECT id, punch_type, punched_at, source, voided, voided_reason FROM punches
      WHERE employee_id = ? AND punched_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
      ORDER BY punched_at DESC, id DESC LIMIT 300`, [e.id]);
  const token = jwt.sign({ kind: 'worker', eid: e.id }, config.jwtSecret, { expiresIn: '10m' });
  res.json({
    employee: { name: e.full_name, code: e.employee_code }, token, correctionDays: settings.correctionDays,
    punches: p.map((r) => ({
      id: r.id, type: r.punch_type, label: LABELS[r.punch_type], at: new Date(r.punched_at).toISOString(),
      source: r.source, voided: !!r.voided, voidedReason: r.voided ? r.voided_reason : null,
    })),
  });
}));

router.post('/correction', pinLimiter, wrap(async (req, res) => {
  let claims;
  try { claims = jwt.verify(String(req.body.token || ''), config.jwtSecret); } catch (e) { throw httpError(400, 'La sesión expiró. Consulta tus registros de nuevo.'); }
  if (claims.kind !== 'worker') throw httpError(400, 'Solicitud inválida.');
  const date = String(req.body.work_date || '');
  const desc = String(req.body.description || '').trim();
  const today = localParts(new Date(), config.tz).dateStr;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today || date < addDays(today, -60)) throw httpError(400, 'Fecha inválida (máximo 60 días atrás).');
  if (desc.length < 10 || desc.length > 500) throw httpError(400, 'Describe el problema (entre 10 y 500 caracteres).');
  const [pend] = await pool.query("SELECT COUNT(*) AS n FROM correction_requests WHERE employee_id = ? AND status = 'pendiente'", [claims.eid]);
  if (pend[0].n >= 5) throw httpError(429, 'Ya tienes 5 solicitudes pendientes. Espera a que se atiendan.');
  const [r] = await pool.query('INSERT INTO correction_requests (employee_id, work_date, description) VALUES (?,?,?)', [claims.eid, date, desc]);
  res.status(201).json({ ok: true, id: r.insertId });
}));

module.exports = router;
