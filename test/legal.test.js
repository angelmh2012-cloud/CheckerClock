'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/lib/legal');

test('días de descanso obligatorio 2027 (art. 74)', () => {
  const d = L.mandatoryHolidays(2027).map((h) => h.date);
  assert.deepEqual(d, ['2027-01-01', '2027-02-01', '2027-03-15', '2027-05-01', '2027-09-16', '2027-11-15', '2027-12-25']);
});
test('festivos 2026 coinciden con el calendario publicado', () => {
  const d = L.mandatoryHolidays(2026).map((h) => h.date);
  assert.ok(d.includes('2026-02-02') && d.includes('2026-03-16') && d.includes('2026-11-16'));
});
test('1 de octubre solo cada seis años (2024, 2030)', () => {
  assert.ok(L.mandatoryHolidays(2030).some((h) => h.date === '2030-10-01'));
  assert.ok(!L.mandatoryHolidays(2027).some((h) => h.date.endsWith('-10-01')));
  assert.ok(L.mandatoryHolidays(2024).some((h) => h.date === '2024-10-01'));
});
test('tabla de vacaciones art. 76 (reforma 2023)', () => {
  const t = { 0: 0, 1: 12, 2: 14, 3: 16, 4: 18, 5: 20, 6: 22, 10: 22, 11: 24, 15: 24, 16: 26, 20: 26, 21: 28, 25: 28, 26: 30, 30: 30, 31: 32 };
  for (const [y, d] of Object.entries(t)) assert.equal(L.vacationDays(Number(y)), d, `${y} años`);
});
test('años de servicio y aniversarios', () => {
  assert.equal(L.serviceYears('2024-03-15', '2027-03-14'), 2);
  assert.equal(L.serviceYears('2024-03-15', '2027-03-15'), 3);
  assert.equal(L.serviceYears('2024-03-15', '2024-03-14'), 0);
  assert.equal(L.anniversary('2024-02-29', 1), '2025-02-28');
});
test('periodos vacacionales: plazo de 6 meses y vencidos', () => {
  const taken = { '2025-01-10': 12 }; // primer periodo (aniv. 2025-01-10) con 12 días tomados
  const p = L.vacationPeriods('2024-01-10', '2027-01-09', (f) => taken[f] || 0);
  assert.equal(p.length, 2);
  assert.equal(p[0].entitled, 12); assert.equal(p[0].pending, 0);
  assert.equal(p[1].entitled, 14); assert.equal(p[1].pending, 14);
  assert.equal(p[1].deadline, '2026-07-10'); assert.equal(p[1].overdue, true);
  assert.equal(p[1].current, true);
});
test('escalón del registro electrónico por tamaño', () => {
  assert.equal(L.registryRollout(5).from, null);
  assert.equal(L.registryRollout(11).from, '2030-01-01');
  assert.equal(L.registryRollout(51).from, '2029-01-01');
  assert.equal(L.registryRollout(251).from, '2027-05-01');
});
test('días laborables: usa el horario y excluye festivos', () => {
  const resolver = (d) => ({ day: require('../src/lib/tz').isoWeekdayOf(d) <= 5 ? {} : null });
  // lun 2027-02-01 (festivo) a vie 2027-02-05
  assert.equal(L.countWorkdays('2027-02-01', '2027-02-05', resolver, new Set(['2027-02-01'])), 4);
  assert.equal(L.countWorkdays('2027-02-01', '2027-02-07', resolver, null), 5);
  assert.equal(L.countWorkdays('2027-02-01', '2027-02-07', null, null), 5);
});
