'use strict';
// Crea la base de datos y las tablas ejecutando db/schema.sql (alternativa a importarlo en phpMyAdmin).
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8')
    .replace(/CREATE DATABASE IF NOT EXISTS checkerclock/, `CREATE DATABASE IF NOT EXISTS \`${config.db.database}\``)
    .replace(/USE checkerclock;/, `USE \`${config.db.database}\`;`);
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user, password: config.db.password,
    multipleStatements: true, charset: 'utf8mb4',
  });
  await conn.query(sql);
  await conn.end();
  console.log(`Base de datos "${config.db.database}" lista.`);
})().catch((e) => { console.error('Error:', e.message); process.exit(1); });
