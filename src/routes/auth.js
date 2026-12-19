'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool, audit } = require('../db');
const config = require('../config');
const { wrap, httpError, rateLimit, requireAuth } = require('../middleware');

const router = express.Router();

router.post('/login', rateLimit({ windowMs: 15 * 60_000, max: 10, key: 'login', message: 'Demasiados intentos de acceso. Intenta en 15 minutos.' }),
  wrap(async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) throw httpError(400, 'Captura usuario y contraseña');
    const [rows] = await pool.query('SELECT * FROM admins WHERE username = ? AND active = 1', [String(username).trim()]);
    const a = rows[0];
    // Comparación en tiempo constante aunque el usuario no exista
    const hash = a ? a.password_hash : '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidi';
    const ok = await bcrypt.compare(String(password), hash);
    if (!a || !ok) {
      await audit(null, 'login_failed', 'admin', null, { username: String(username).slice(0, 50), ip: req.ip });
      throw httpError(401, 'Usuario o contraseña incorrectos');
    }
    const token = jwt.sign(
      { kind: 'admin', sub: a.id, username: a.username, role: a.role, name: a.full_name },
      config.jwtSecret, { expiresIn: '8h' });
    res.cookie('cc_token', token, {
      httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, maxAge: 8 * 3600 * 1000,
    });
    await audit(a.id, 'login', 'admin', a.id, { ip: req.ip });
    res.json({ ok: true, user: { id: a.id, username: a.username, name: a.full_name, role: a.role } });
  }));

router.post('/logout', (req, res) => {
  res.clearCookie('cc_token');
  res.json({ ok: true });
});

router.get('/me', requireAuth, wrap(async (req, res) => {
  const [rows] = await pool.query(
    'SELECT a.department_id, d.name AS department FROM admins a LEFT JOIN departments d ON d.id = a.department_id WHERE a.id = ?', [req.admin.id]);
  res.json({ user: { ...req.admin, department_id: rows[0] ? rows[0].department_id : null, department: rows[0] ? rows[0].department : null }, tz: config.tz });
}));

module.exports = router;
