'use strict';
// Uso: npm run create-admin -- <usuario> "<Nombre completo>"
// La contraseña se pide por consola (no queda en el historial) o se toma de ADMIN_PASSWORD.
const readline = require('readline');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(q, (a) => { rl.close(); r(a); }));
}

(async () => {
  const username = process.argv[2];
  const fullName = process.argv[3] || username;
  if (!username) { console.error('Uso: npm run create-admin -- <usuario> "<Nombre completo>"'); process.exit(1); }
  const pass = process.env.ADMIN_PASSWORD || await ask('Contraseña (mínimo 10 caracteres): ');
  if (pass.length < 10) { console.error('La contraseña debe tener al menos 10 caracteres.'); process.exit(1); }
  const hash = await bcrypt.hash(pass, 11);
  await pool.query(
    `INSERT INTO admins (username, password_hash, full_name, role) VALUES (?,?,?,'admin')
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), full_name = VALUES(full_name), active = 1`,
    [username, hash, fullName]);
  console.log(`Administrador "${username}" listo.`);
  await pool.end();
})().catch((e) => { console.error('Error:', e.message); process.exit(1); });
