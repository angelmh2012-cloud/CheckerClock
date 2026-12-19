'use strict';
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const { pool } = require('./db');
const { errorHandler } = require('./middleware');
const { getSettings } = require('./services/data');

const app = express();
if (config.trustProxy) app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    // La cámara solo se permite en este mismo sitio
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'",
  });
  next();
});

app.use(cookieParser());
// La foto de verificación viaja como data URL (JPEG ~ <1 MB); el resto son JSON pequeños
app.use('/api/kiosk/punch', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '100kb' }));

app.use('/api/kiosk', require('./routes/kiosk'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/org', require('./routes/org'));
app.use('/api/hr', require('./routes/hr'));
app.use('/api/closures', require('./routes/closures'));
app.use('/api/compliance', require('./routes/compliance'));
app.get('/api/health', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); } catch (e) { res.status(503).json({ ok: false }); }
});
app.use('/api', (req, res) => res.status(404).json({ error: 'No encontrado' }));

app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
app.use(errorHandler);

// Eliminar fotos de verificación vencidas (política de retención)
async function purgeOldPhotos() {
  try {
    const s = await getSettings();
    const [rows] = await pool.query(
      `SELECT id, photo_path FROM punches
        WHERE photo_path IS NOT NULL AND punched_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) LIMIT 500`,
      [s.photoRetentionDays]);
    for (const r of rows) {
      const full = path.resolve(config.uploadDir, r.photo_path);
      if (full.startsWith(config.uploadDir + path.sep)) { try { fs.unlinkSync(full); } catch (e) { /* ya no existe */ } }
      await pool.query('UPDATE punches SET photo_path = NULL WHERE id = ?', [r.id]);
    }
    if (rows.length) console.log(`Fotos vencidas eliminadas: ${rows.length}`);
  } catch (e) { console.error('Error al depurar fotos:', e.message); }
}

if (require.main === module) {
  fs.mkdirSync(config.uploadDir, { recursive: true });
  pool.query('SELECT 1').then(() => {
    app.listen(config.port, () => console.log(`CheckerClock escuchando en http://localhost:${config.port}  (zona horaria: ${config.tz})`));
    purgeOldPhotos();
    setInterval(purgeOldPhotos, 24 * 3600 * 1000).unref();
  }).catch((e) => {
    console.error('No se pudo conectar a MariaDB:', e.message);
    console.error('Revisa DB_HOST/DB_USER/DB_PASSWORD/DB_NAME en .env y que el servicio MariaDB esté iniciado (XAMPP → MySQL → Start).');
    process.exit(1);
  });
}

module.exports = app;
