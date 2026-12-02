'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeEmployee, nextAllowed, pickParams } = require('../src/lib/hours');
const { zonedToUtc } = require('../src/lib/tz');

const TZ = 'America/Mexico_City'; // UTC-6 todo el año desde 2022
const PARAMS = [
  { year: 2026, weekly_max_hours: 48, ot_double_weekly: 9, ot_triple_weekly: 4, ot_daily_max: 4 },
  { year: 2027, weekly_max_hours: 46, ot_double_weekly: 9, ot_triple_weekly: 4, ot_daily_max: 4 },
  { year: 2030, weekly_max_hours: 40, ot_double_weekly: 12, ot_triple_weekly: 4, ot_daily_max: 4 },
];
const OFFICE = { name: 'Oficina', shiftType: 'diurna', hasMeal: true, mealMinutes: 60, mealPaid: false, toleranceMinutes: 10 };
const NIGHT = { name: 'Nocturno', shiftType: 'nocturna', hasMeal: false, mealMinutes: 0, mealPaid: false, toleranceMinutes: 10 };

const at = (date, time) => zonedToUtc(date, time, TZ);
let id = 0;
const P = (type, date, time) => ({ id: ++id, type, at: at(date, time) });
const base = { paramsRows: PARAMS, settings: { autoDeductMeal: true, weekStart: 1, maxOpenHours: 16 }, tz: TZ, now: at('2031-01-01', '12:00') };
const officeSched = () => ({ schedule: OFFICE, day: { startTime: '09:00:00', endTime: '18:00:00' } });

test('zonedToUtc: 09:00 en CDMX = 15:00 UTC', () => {
  assert.equal(zonedToUtc('2027-03-01', '09:00', TZ).toISOString(), '2027-03-01T15:00:00.000Z');
});

test('día normal con comida real descontada', () => {
  const r = computeEmployee({
    ...base, getSchedule: officeSched,
    punches: [
      P('ENTRADA', '2027-03-01', '09:00'), P('SALIDA_COMIDA', '2027-03-01', '14:00'),
      P('REGRESO_COMIDA', '2027-03-01', '15:00'), P('SALIDA', '2027-03-01', '18:00'),
    ],
  });
  const w = r.weeks[0];
  assert.equal(w.workedMin, 8 * 60);
  assert.equal(w.overtimeMin, 0);
  assert.equal(w.status, 'ok');
});

test('turno nocturno que cruza la medianoche se asigna al día de entrada', () => {
  const r = computeEmployee({
    ...base,
    getSchedule: () => ({ schedule: NIGHT, day: { startTime: '22:00:00', endTime: '05:00:00' } }),
    punches: [P('ENTRADA', '2027-03-01', '22:00'), P('SALIDA', '2027-03-02', '05:00')],
  });
  assert.equal(r.weeks.length, 1);
  assert.equal(r.weeks[0].days.length, 1);
  assert.equal(r.weeks[0].days[0].date, '2027-03-01');
  assert.equal(r.weeks[0].workedMin, 7 * 60);
  assert.equal(r.weeks[0].overtimeMin, 0); // 7 h = límite nocturno
});

test('turno de domingo a lunes cuenta en la semana del domingo', () => {
  const r = computeEmployee({
    ...base,
    getSchedule: () => ({ schedule: NIGHT, day: { startTime: '22:00:00', endTime: '05:00:00' } }),
    punches: [P('ENTRADA', '2027-03-07', '22:00'), P('SALIDA', '2027-03-08', '05:00')], // 7-mar-2027 es domingo
  });
  assert.equal(r.weeks[0].weekStart, '2027-03-01');
  assert.equal(r.weeks[0].sundayMin, 7 * 60);
});

test('comida no checada: se descuenta la programada', () => {
  const r = computeEmployee({
    ...base, getSchedule: officeSched,
    punches: [P('ENTRADA', '2027-03-02', '09:00'), P('SALIDA', '2027-03-02', '18:00')],
  });
  assert.equal(r.weeks[0].workedMin, 8 * 60);
  assert.ok(r.sessions[0].flags.some((f) => f.includes('Comida no checada')));
});

test('comida pagada no se descuenta', () => {
  const paid = { ...OFFICE, mealPaid: true };
  const r = computeEmployee({
    ...base, getSchedule: () => ({ schedule: paid, day: { startTime: '09:00:00', endTime: '18:00:00' } }),
    punches: [
      P('ENTRADA', '2027-03-02', '09:00'), P('SALIDA_COMIDA', '2027-03-02', '14:00'),
      P('REGRESO_COMIDA', '2027-03-02', '15:00'), P('SALIDA', '2027-03-02', '18:00'),
    ],
  });
  assert.equal(r.weeks[0].workedMin, 9 * 60);
  assert.equal(r.weeks[0].days[0].overtimeMin, 60); // 9 h - 8 h diarias
});

test('2027: 5 días de 10 h = 50 h; tope 46 h => extra por día y por semana, doble hasta 9 h', () => {
  const punches = [];
  for (let d = 1; d <= 5; d++) {
    const date = `2027-03-0${d}`;
    punches.push(P('ENTRADA', date, '08:00'), P('SALIDA', date, '18:00'));
  }
  const noMeal = { ...OFFICE, hasMeal: false };
  const r = computeEmployee({
    ...base, getSchedule: () => ({ schedule: noMeal, day: { startTime: '08:00:00', endTime: '18:00:00' } }), punches,
  });
  const w = r.weeks[0];
  assert.equal(w.workedMin, 50 * 60);
  // 5 días x 2 h extra diarias = 10 h; ordinarias 40 h (< 46) => 10 h extra total
  assert.equal(w.overtimeMin, 10 * 60);
  assert.equal(w.otDoubleMin, 9 * 60);
  assert.equal(w.otTripleMin, 1 * 60);
  assert.equal(w.otIllegalMin, 0);
  // Extra en 5 días (la reforma permite extra en máximo 4 días por semana) => advertencia
  assert.equal(w.status, 'advertencia');
  assert.ok(w.alerts.some((a) => a.includes('más de 4 días')));
});

test('2030: 6 días de 8 h = 48 h; tope 40 h => 8 h extra por exceder la semana', () => {
  const punches = [];
  for (let d = 4; d <= 9; d++) { // lun 4-mar-2030 a sáb 9
    const date = `2030-03-${String(d).padStart(2, '0')}`;
    punches.push(P('ENTRADA', date, '08:00'), P('SALIDA', date, '16:00'));
  }
  const noMeal = { ...OFFICE, hasMeal: false };
  const r = computeEmployee({
    ...base, getSchedule: () => ({ schedule: noMeal, day: null }), punches,
  });
  const w = r.weeks[0];
  assert.equal(w.capMin, 40 * 60);
  assert.equal(w.ordinaryMin, 40 * 60);
  assert.equal(w.overtimeMin, 8 * 60);
  assert.equal(w.otDoubleMin, 8 * 60);
  assert.ok(w.alerts.some((a) => a.includes('jornada semanal')));
});

test('tiempo extra por encima del máximo legal => incumple', () => {
  const punches = [];
  for (let d = 1; d <= 6; d++) {
    const date = `2027-03-0${d}`;
    punches.push(P('ENTRADA', date, '07:00'), P('SALIDA', date, '19:00')); // 12 h x 6 = 72 h
  }
  const noMeal = { ...OFFICE, hasMeal: false };
  const r = computeEmployee({ ...base, getSchedule: () => ({ schedule: noMeal, day: null }), punches });
  assert.equal(r.weeks[0].status, 'incumple');
  assert.ok(r.weeks[0].otIllegalMin > 0);
});

test('entrada sin salida antigua queda incompleta y no suma horas', () => {
  const r = computeEmployee({
    ...base, getSchedule: officeSched,
    punches: [P('ENTRADA', '2027-03-01', '09:00'), P('ENTRADA', '2027-03-02', '09:00'), P('SALIDA', '2027-03-02', '18:00')],
  });
  assert.equal(r.sessions[0].status, 'incompleta');
  assert.equal(r.sessions[0].workedMin, 0);
  assert.equal(r.weeks[0].status, 'advertencia');
});

test('retardo respeta la tolerancia', () => {
  const r = computeEmployee({
    ...base, getSchedule: officeSched,
    punches: [P('ENTRADA', '2027-03-02', '09:25'), P('SALIDA', '2027-03-02', '18:25')],
  });
  assert.equal(r.sessions[0].lateMin, 15); // 25 - 10 de tolerancia
});

test('pickParams usa el año anterior más cercano', () => {
  assert.equal(pickParams(PARAMS, 2028).weeklyMaxHours, 46);
  assert.equal(pickParams(PARAMS, 2035).weeklyMaxHours, 40);
});

test('nextAllowed: flujo de checadas', () => {
  const now = new Date();
  const mk = (type, msAgo = 3600000) => ({ type, at: new Date(now - msAgo) });
  assert.deepEqual(nextAllowed({ lastPunch: null, schedule: OFFICE, now }).allowed, ['ENTRADA']);
  assert.deepEqual(nextAllowed({ lastPunch: mk('ENTRADA'), schedule: OFFICE, now }).allowed, ['SALIDA_COMIDA', 'SALIDA']);
  assert.deepEqual(nextAllowed({ lastPunch: mk('ENTRADA'), schedule: NIGHT, now }).allowed, ['SALIDA']);
  assert.deepEqual(nextAllowed({ lastPunch: mk('SALIDA_COMIDA'), schedule: OFFICE, now }).allowed, ['REGRESO_COMIDA']);
  assert.deepEqual(nextAllowed({ lastPunch: mk('REGRESO_COMIDA'), schedule: OFFICE, now, mealTakenInSession: true }).allowed, ['SALIDA']);
  assert.deepEqual(nextAllowed({ lastPunch: mk('SALIDA'), schedule: OFFICE, now }).allowed, ['ENTRADA']);
  const stale = nextAllowed({ lastPunch: mk('ENTRADA', 20 * 3600000), schedule: OFFICE, now });
  assert.deepEqual(stale.allowed, ['ENTRADA']);
  assert.equal(stale.stale, true);
});
