'use strict';
const crypto = require('crypto');
const { pool } = require('../db');
const config = require('../config');

/** HMAC de los datos que no deben cambiar nunca en una checada (la anulación no los toca). */
function sealOf(p) {
  const at = new Date(p.punched_at).toISOString();
  const msg = [p.id, p.employee_id, p.punch_type, at, p.source, p.clock_id || ''].join('|');
  return crypto.createHmac('sha256', config.sealSecret).update(msg).digest('hex');
}

/** Inserta una checada y le pone su sello. Devuelve el id. */
async function insertPunch(f) {
  const [r] = await pool.query(
    `INSERT INTO punches (employee_id, punch_type, punched_at, source, photo_requested, photo_path, ip_address, note, created_by, clock_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [f.employee_id, f.punch_type, f.punched_at, f.source, f.photo_requested ? 1 : 0, f.photo_path || null,
      f.ip_address || null, f.note || null, f.created_by || null, f.clock_id || null]);
  const seal = sealOf({ id: r.insertId, employee_id: f.employee_id, punch_type: f.punch_type, punched_at: f.punched_at, source: f.source, clock_id: f.clock_id });
  await pool.query('UPDATE punches SET seal = ? WHERE id = ?', [seal, r.insertId]);
  return r.insertId;
}

/** Revisa los sellos de las checadas de un rango UTC: { total, ok, tampered: [ids], unsealed } */
async function verifySeals(fromUtc, toUtc) {
  const [rows] = await pool.query(
    `SELECT id, employee_id, punch_type, punched_at, source, clock_id, seal FROM punches
      WHERE punched_at >= ? AND punched_at < ?`, [fromUtc, toUtc]);
  const out = { total: rows.length, ok: 0, tampered: [], unsealed: 0 };
  for (const r of rows) {
    if (!r.seal) { out.unsealed += 1; continue; }
    const a = Buffer.from(sealOf(r)); const b = Buffer.from(String(r.seal));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) out.ok += 1; else out.tampered.push(r.id);
  }
  return out;
}

module.exports = { sealOf, insertPunch, verifySeals };
