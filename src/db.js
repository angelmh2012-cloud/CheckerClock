'use strict';
const mysql = require('mysql2/promise');
const config = require('./config');

// timezone 'Z': los DATETIME se guardan y leen como UTC.
// Los DATE se devuelven como texto 'YYYY-MM-DD' para evitar corrimientos de zona horaria.
const pool = mysql.createPool({
  ...config.db,
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4',
  timezone: 'Z',
  dateStrings: ['DATE'],
  decimalNumbers: true,
});

// Cada conexión trabaja en UTC (TIMESTAMP / CURRENT_TIMESTAMP / UTC_TIMESTAMP consistentes)
pool.pool.on('connection', (conn) => { conn.query("SET time_zone = '+00:00'"); });

async function audit(adminId, action, entity, entityId, detail) {
  try {
    await pool.query(
      'INSERT INTO audit_log (admin_id, action, entity, entity_id, detail) VALUES (?,?,?,?,?)',
      [adminId || null, action, entity, entityId == null ? null : String(entityId),
        detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail))]
    );
  } catch (e) {
    console.error('No se pudo escribir la bitácora:', e.message);
  }
}

module.exports = { pool, audit };
