'use strict';
// Crea la base de datos y las tablas ejecutando db/schema.sql (alternativa a importarlo en phpMyAdmin).
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../src/config');
const L = require('../src/lib/legal');

(async () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8')
    .replace(/CREATE DATABASE IF NOT EXISTS checkerclock/, `CREATE DATABASE IF NOT EXISTS \`${config.db.database}\``)
    .replace(/USE checkerclock;/, `USE \`${config.db.database}\`;`);
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user, password: config.db.password,
    multipleStatements: true, charset: 'utf8mb4',
  });
  await conn.query(sql);

  // --- Migración de datos (idempotente) ---
  await conn.query(`USE \`${config.db.database}\``);
  // 1) Departamentos que antes eran texto libre en la persona -> catálogo
  const [legacy] = await conn.query("SELECT DISTINCT department FROM employees WHERE department_id IS NULL AND department IS NOT NULL AND TRIM(department) <> ''");
  for (const { department } of legacy) {
    const name = String(department).trim();
    let base = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'DEP';
    let code = base; let n = 1;
    while ((await conn.query('SELECT id FROM departments WHERE code = ?', [code]))[0].length) { n += 1; code = `${base.slice(0, 16)}-${n}`; }
    const [ex] = await conn.query('SELECT id FROM departments WHERE name = ? LIMIT 1', [name]);
    const id = ex.length ? ex[0].id : (await conn.query('INSERT INTO departments (code, name) VALUES (?,?)', [code, name]))[0].insertId;
    await conn.query('UPDATE employees SET department_id = ? WHERE department = ? AND department_id IS NULL', [id, department]);
    console.log(`Departamento migrado: ${name} (${code})`);
  }
  // 2) Días de descanso obligatorio (art. 74) de 2026 a 2030 + jornada electoral federal 2027 (verificar)
  for (let y = 2026; y <= 2030; y++) {
    for (const h of L.mandatoryHolidays(y)) {
      await conn.query('INSERT IGNORE INTO holidays (holiday_date, name, source) VALUES (?,?,?)', [h.date, h.name, `LFT ${h.ref}`]);
    }
  }
  await conn.query("INSERT IGNORE INTO holidays (holiday_date, name, source) VALUES ('2027-06-06', 'Jornada electoral federal (verificar)', 'LFT art. 74 fr. IX')");
  await conn.end();
  console.log(`Base de datos "${config.db.database}" lista.`);
})().catch((e) => { console.error('Error:', e.message); process.exit(1); });
