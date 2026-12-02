'use strict';
const jwt = require('jsonwebtoken');
const config = require('./config');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Limitador en memoria: max peticiones por ventana por IP+clave. */
function rateLimit({ windowMs, max, key = 'rl', message = 'Demasiados intentos. Espera un momento.' }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) {
      const fresh = arr.filter((t) => now - t < windowMs);
      if (fresh.length) hits.set(k, fresh); else hits.delete(k);
    }
  }, windowMs).unref();
  return (req, res, next) => {
    const k = `${key}:${req.ip}`;
    const now = Date.now();
    const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: message });
    arr.push(now);
    hits.set(k, arr);
    next();
  };
}

function requireAuth(req, res, next) {
  const token = req.cookies && req.cookies.cc_token;
  if (!token) return res.status(401).json({ error: 'Sesión no iniciada' });
  try {
    const p = jwt.verify(token, config.jwtSecret);
    if (p.kind !== 'admin') throw new Error('bad token');
    req.admin = { id: p.sub, username: p.username, role: p.role, name: p.name };
    next();
  } catch (e) {
    res.status(401).json({ error: 'Sesión expirada' });
  }
}

/** Solo lectura para 'viewer'; escritura solo 'admin'. */
function writeNeedsAdmin(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Tu usuario es de solo consulta' });
  next();
}

function onlyAdmin(req, res, next) {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Requiere rol de administrador' });
  next();
}

function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (err.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({ error: 'Ya existe un registro con ese valor (duplicado)' });
  }
  if (err.code === 'ER_ROW_IS_REFERENCED_2') {
    return res.status(409).json({ error: 'No se puede eliminar: está en uso' });
  }
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'El archivo es demasiado grande' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Error interno del servidor' : err.message });
}

module.exports = { wrap, httpError, rateLimit, requireAuth, writeNeedsAdmin, onlyAdmin, errorHandler };
