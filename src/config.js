'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const bool = (v, d = false) => (v === undefined ? d : ['1', 'true', 'yes', 'si'].includes(String(v).toLowerCase()));

const config = {
  port: Number(process.env.PORT) || 3000,
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'checkerclock',
  },
  jwtSecret: process.env.JWT_SECRET || '',
  cookieSecure: bool(process.env.COOKIE_SECURE, false),
  trustProxy: bool(process.env.TRUST_PROXY, false),
  tz: process.env.TZ_NAME || 'America/Mexico_City',
  uploadDir: path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads')),
};

if (!config.jwtSecret || config.jwtSecret.startsWith('cambia-esto')) {
  if (process.env.NODE_ENV === 'production') {
    console.error('ERROR: define un JWT_SECRET seguro en el archivo .env');
    process.exit(1);
  }
  console.warn('AVISO: JWT_SECRET no está definido; se usa uno temporal (las sesiones se pierden al reiniciar).');
  config.jwtSecret = require('crypto').randomBytes(32).toString('hex');
}

// Sello de integridad de las checadas. Usa una clave propia (SEAL_SECRET) para poder rotar JWT_SECRET sin invalidarlos.
config.sealSecret = process.env.SEAL_SECRET || config.jwtSecret;
if (!process.env.SEAL_SECRET && process.env.NODE_ENV === 'production') {
  console.warn('AVISO: define SEAL_SECRET en .env; mientras tanto el sello de checadas usa JWT_SECRET.');
}

module.exports = config;
