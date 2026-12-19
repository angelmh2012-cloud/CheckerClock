'use strict';
// Panel de cumplimiento normativo (LFT / disposiciones STPS). Cada punto dice qué se revisó y cómo corregirlo.
const express = require('express');
const { pool } = require('../db');
const config = require('../config');
const { wrap, requireAuth } = require('../middleware');
const R = require('../services/reportRows');
const { getSettings } = require('../services/data');
const { verifySeals } = require('../services/punches');
const L = require('../lib/legal');
const { addDays, diffDays } = require('../lib/tz');

const router = express.Router();
router.use(requireAuth);

const SOURCES = [
  'Decreto DOF 1-may-2026 (reducción de jornada; art. 132 fr. XXXIV) — leído de fuentes secundarias (Deloitte, ILC Abogados, Sicheca).',
  'Disposiciones STPS del 16-dic-2026 (ámbito, escalones por tamaño, datos del registro, conservación) — resumen de proveedores comerciales (Audantra, AuxiliarRH); no se pudo contrastar con el texto del DOF.',
  'LFT arts. 69, 71, 73, 74 (descansos), 76-81 (vacaciones) — texto vigente consultado en fuentes públicas.',
];

router.get('/', wrap(async (req, res) => {
  const today = R.todayLocal();
  const year = Number(today.slice(0, 4));
  const settings = await getSettings();
  const checks = [];
  const add = (id, area, title, status, detail, action) => checks.push({ id, area, title, status, detail, action: action || null });

  // 1. Parámetros de jornada
  const [lp] = await pool.query('SELECT year FROM legal_params WHERE year BETWEEN ? AND ?', [year, year + 2]);
  const have = new Set(lp.map((r) => r.year));
  const missing = [year, year + 1, year + 2].filter((y) => !have.has(y));
  add('legal_params', 'Jornada', 'Parámetros de jornada máxima cargados', missing.length ? 'bad' : 'ok',
    missing.length ? `Faltan los años ${missing.join(', ')} en “Jornada legal”.` : `Hay parámetros para ${year}–${year + 2}.`,
    missing.length ? 'Agrega los años faltantes en Jornada legal.' : 'Verifica los valores contra el texto oficial del DOF antes de usarlos en nómina.');

  // 2. Datos del patrón
  const emptyEmployer = [!settings.employerName && 'razón social', !settings.employerRfc && 'RFC o registro patronal'].filter(Boolean);
  add('employer', 'Registro electrónico', 'Datos de la persona empleadora en el registro', emptyEmployer.length ? 'warn' : 'ok',
    emptyEmployer.length ? `Falta capturar: ${emptyEmployer.join(' y ')}.` : 'Razón social y RFC capturados.',
    emptyEmployer.length ? 'Captúralos en Configuración (employer_name, employer_rfc).' : null);

  // 3. Tamaño de la plantilla y fecha de obligatoriedad
  const [[hc]] = await pool.query('SELECT COUNT(*) AS n FROM employees WHERE active = 1');
  const roll = L.registryRollout(hc.n);
  let rollDetail; let rollStatus = 'info';
  if (!roll.from) rollDetail = `${hc.n} ${hc.n === 1 ? "persona activa" : "personas activas"}: ${roll.label}. Queda fuera de la obligación del registro electrónico, pero los límites de jornada, descansos y horas extra sí aplican.`;
  else if (roll.from <= today) { rollDetail = `${hc.n} ${hc.n === 1 ? "persona activa" : "personas activas"}: ${roll.label}. El registro electrónico es obligatorio desde ${roll.from}.`; rollStatus = 'ok'; }
  else rollDetail = `${hc.n} ${hc.n === 1 ? "persona activa" : "personas activas"}: ${roll.label}. Será obligatorio a partir del ${roll.from} (faltan ${diffDays(today, roll.from)} días). Este sistema ya cubre los datos y exportaciones requeridos.`;
  add('rollout', 'Registro electrónico', 'Escalón de obligatoriedad según el tamaño del centro de trabajo', rollStatus, rollDetail,
    'Se calcula con la plantilla total; si tienes varios centros de trabajo, el conteo es por centro. Confirma en el DOF.');

  // 4. Datos de cada persona
  const [[miss]] = await pool.query(
    `SELECT SUM(job_title IS NULL OR job_title = '') AS no_title, SUM(hired_on IS NULL) AS no_hire, SUM(department_id IS NULL) AS no_dept
       FROM employees WHERE active = 1`);
  const parts = [];
  if (miss.no_title > 0) parts.push(`${miss.no_title} sin puesto`);
  if (miss.no_hire > 0) parts.push(`${miss.no_hire} sin fecha de ingreso`);
  if (miss.no_dept > 0) parts.push(`${miss.no_dept} sin departamento`);
  add('worker_data', 'Registro electrónico', 'Datos de cada persona (nombre, CURP, puesto)', parts.length ? 'warn' : 'ok',
    parts.length ? `Personas activas con datos incompletos: ${parts.join(', ')}.` : 'Todas las personas activas tienen puesto, ingreso y departamento.',
    parts.length ? 'Complétalos en Personas.' : null);

  // 5. Identificación del reloj
  const [[ck]] = await pool.query("SELECT COUNT(*) AS n FROM clocks WHERE active = 1");
  const [[noClock]] = await pool.query("SELECT COUNT(*) AS n FROM punches WHERE source = 'kiosko' AND clock_id IS NULL AND punched_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)");
  let ckStatus = 'ok'; let ckDetail = `${ck.n} reloj(es) activo(s); exigir reloj registrado: ${settings.requireClock ? 'sí' : 'no'}.`;
  if (!ck.n) { ckStatus = 'warn'; ckDetail = 'No hay relojes registrados: no se puede saber desde qué dispositivo se checó.'; }
  else if (!settings.requireClock && noClock.n > 0) { ckStatus = 'warn'; ckDetail += ` ${noClock.n} checadas de los últimos 30 días no tienen reloj identificado.`; }
  add('clocks', 'Registro electrónico', 'Cada checada identifica el reloj de origen', ckStatus, ckDetail,
    ckStatus === 'ok' ? null : 'Registra tus relojes en Relojes y activa “exigir reloj” en Configuración cuando todos estén activados.');

  // 6. Integridad
  const from30 = new Date(Date.now() - 30 * 86400000);
  const seals = await verifySeals(from30, new Date(Date.now() + 86400000));
  const [[man]] = await pool.query("SELECT SUM(source = 'manual') AS manual_n, COUNT(*) AS n FROM punches WHERE punched_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)");
  let sealStatus = 'ok'; let sealDetail = `${seals.ok} de ${seals.total} checadas de los últimos 30 días con sello válido.`;
  if (seals.tampered.length) { sealStatus = 'bad'; sealDetail = `${seals.tampered.length} checada(s) no coinciden con su sello (ids: ${seals.tampered.slice(0, 10).join(', ')}): alguien modificó la base de datos o cambió la clave SEAL_SECRET.`; }
  else if (seals.unsealed) { sealStatus = 'info'; sealDetail += ` ${seals.unsealed} anteriores a esta función no tienen sello.`; }
  if (man.n && man.manual_n / man.n > 0.1) { if (sealStatus === 'ok') sealStatus = 'warn'; sealDetail += ` Capturas manuales: ${man.manual_n} de ${man.n} (${Math.round(100 * man.manual_n / man.n)} %).`; }
  add('integrity', 'Registro electrónico', 'Registros inalterables (sello y anulación con motivo)', sealStatus, sealDetail,
    seals.tampered.length ? 'Investiga las checadas señaladas y restaura desde un respaldo si procede.' : 'Las checadas nunca se editan ni se borran: solo se anulan con motivo.');

  // 7. Conservación
  const [[old]] = await pool.query("SELECT COUNT(*) AS n FROM employees WHERE active = 0 AND ended_on IS NOT NULL AND ended_on < DATE_SUB(CURDATE(), INTERVAL 1 YEAR)");
  add('retention', 'Registro electrónico', 'Conservación durante la relación laboral y un año después', 'ok',
    `El sistema no borra checadas. ${old.n ? `${old.n} persona(s) ya cumplieron más de un año desde su baja; sus registros se conservan hasta que decidas archivarlos.` : 'Sin bajas con más de un año.'} Las fotos de verificación se eliminan a los ${settings.photoRetentionDays} días (no forman parte del registro).`,
    'Respalda la base de datos con regularidad (mysqldump).');

  // 8. Exportación
  add('export', 'Registro electrónico', 'Entrega a la autoridad en JSON o CSV, y PDF', 'ok',
    'Reportes → “Registro de jornada” exporta JSON y CSV con los datos del art. 132 fr. XXXIV; los cierres también se descargan en Excel y se imprimen/guardan como PDF desde el navegador.', null);

  // 9. Acceso de la persona y correcciones
  const [[pin]] = await pool.query('SELECT SUM(pin_hash IS NOT NULL) AS with_pin, COUNT(*) AS n FROM employees WHERE active = 1');
  const [[cr]] = await pool.query("SELECT COUNT(*) AS n, MIN(requested_at) AS oldest FROM correction_requests WHERE status = 'pendiente'");
  const noPin = pin.n - (pin.with_pin || 0);
  let accStatus = 'ok'; let accDetail = `${pin.with_pin || 0} de ${pin.n} ${pin.n === 1 ? "persona tiene" : "personas tienen"} PIN para consultar sus registros.`;
  if (noPin > 0) { accStatus = 'warn'; accDetail += ` Faltan ${noPin}.`; }
  if (cr.n > 0) { accDetail += ` Hay ${cr.n} solicitud(es) de corrección pendiente(s).`; if (accStatus === 'ok') accStatus = 'warn'; }
  add('worker_access', 'Registro electrónico', 'La persona puede consultar su registro y pedir corrección', accStatus, accDetail,
    accStatus === 'ok' ? null : 'Genera PINs en Personas y atiende las solicitudes en Solicitudes.');

  // 10. Exenciones
  const [[ex]] = await pool.query('SELECT COUNT(*) AS n FROM employees WHERE active = 1 AND registry_exempt = 1');
  add('exempt', 'Registro electrónico', 'Excepciones al registro (personal de confianza, ventas, etc.)', 'info',
    ex.n ? `${ex.n} persona(s) marcadas como exceptuadas. La excepción es solo del registro: sus límites de jornada, descansos y conservación de documentos se mantienen.` : 'Nadie está marcado como exceptuado.', null);

  // 11. Descansos, domingos, festivos y faltas (últimos 28 días)
  const to = addDays(today, -1); const fromD = addDays(today, -28);
  const rep = await R.buildReport({ from: fromD, to }, null);
  const labor = await R.laborCompliance(rep);
  const sum = R.summarize(rep, labor).total;
  const lines = [];
  if (sum.weeksWithoutRest) lines.push(`${sum.weeksWithoutRest} semana(s) con 7 días trabajados (art. 69: 1 día de descanso por cada 6)`);
  if (sum.restDays) lines.push(`${sum.restDays} descanso(s) del horario trabajados (pago doble adicional, art. 73)`);
  if (sum.holidays) lines.push(`${sum.holidays} día(s) festivo(s) trabajados (pago triple, art. 75)`);
  if (sum.sundays) lines.push(`${sum.sundays} domingo(s) trabajados (prima dominical 25 %, art. 71)`);
  if (sum.absences) lines.push(`${sum.absences} falta(s) sin justificar`);
  if (sum.weeksFail) lines.push(`${sum.weeksFail} semana(s) rebasan el máximo legal de horas`);
  const bad = sum.weeksWithoutRest + sum.weeksFail;
  add('rest_days', 'Jornada y descansos', `Descansos y pagos especiales (${fromD} a ${to})`, bad ? 'bad' : (lines.length ? 'warn' : 'ok'),
    lines.length ? lines.join(' · ') + '.' : 'Sin hallazgos en los últimos 28 días.',
    lines.length ? 'Revisa el detalle por persona en Reportes → Cumplimiento laboral.' : null);

  // 12. Vacaciones
  const [emps] = await pool.query('SELECT id, hired_on FROM employees WHERE active = 1');
  let overdue = 0; let noHire = 0; let overdueDays = 0;
  for (const e of emps) {
    if (!e.hired_on) { noHire += 1; continue; }
    const [inc] = await pool.query(
      `SELECT i.start_date, i.days FROM incidents i JOIN incident_types t ON t.id = i.type_id
        WHERE i.employee_id = ? AND t.category = 'vacaciones' AND i.status = 'aprobada'`, [e.id]);
    const rows = inc.map((i) => ({ s: String(i.start_date).slice(0, 10), d: i.days }));
    const p = L.vacationPeriods(String(e.hired_on).slice(0, 10), today, (f, t) => rows.filter((r) => r.s >= f && r.s < t).reduce((a, r) => a + r.d, 0));
    const ov = p.filter((x) => x.overdue);
    if (ov.length) { overdue += 1; overdueDays += ov.reduce((a, x) => a + x.pending, 0); }
  }
  add('vacations', 'Vacaciones', 'Vacaciones concedidas dentro de los 6 meses posteriores al aniversario (art. 81)', overdue ? 'warn' : 'ok',
    overdue ? `${overdue} persona(s) con ${overdueDays} día(s) de vacaciones pendientes fuera del plazo.` : 'Ninguna persona tiene vacaciones vencidas.' + (noHire ? ` ${noHire} sin fecha de ingreso (no se puede calcular).` : ''),
    overdue ? 'Programa esas vacaciones en Vacaciones. Las vacaciones no pueden compensarse con dinero (art. 79).' : null);

  // 13. Festivos cargados
  const [[hol]] = await pool.query('SELECT COUNT(*) AS n FROM holidays WHERE active = 1 AND holiday_date BETWEEN ? AND ?', [`${year}-01-01`, `${year + 1}-12-31`]);
  add('holidays', 'Jornada y descansos', 'Calendario de descansos obligatorios (art. 74) cargado', hol.n >= 10 ? 'ok' : 'warn',
    hol.n ? `${hol.n} festivos cargados para ${year}–${year + 1}.` : `No hay festivos cargados para ${year}–${year + 1}.`,
    hol.n >= 10 ? 'Agrega la jornada electoral (art. 74 fr. IX) cuando se publique.' : 'Genéralos en Festivos con “Generar art. 74”.');

  // 14. Contingencias y privacidad (limitaciones declaradas)
  add('contingency', 'Registro electrónico', 'Procedimiento si fallan la energía o la red', 'info',
    'El checador no guarda checadas sin conexión. En una falla se capturan manualmente en Checadas con el motivo (queda en bitácora y marcada como “Manual”). Documenta este procedimiento por escrito.',
    'Pendiente de tu empresa: política escrita de contingencia.');
  add('privacy', 'Privacidad', 'Datos personales (CURP y foto)', 'info',
    'El sistema no usa biometría ni reconocimiento facial: la foto aleatoria solo la revisa una persona. Publica un aviso de privacidad (LFPDPPP) y limita el acceso a la carpeta uploads/.', null);

  res.json({ generated_at: new Date().toISOString(), today, headcount: hc.n, rollout: roll, checks, sources: SOURCES,
    verified: false, note: 'Resumen de apoyo. Verifica contra el texto oficial del DOF y con tu abogado laboralista.' });
}));

module.exports = router;
