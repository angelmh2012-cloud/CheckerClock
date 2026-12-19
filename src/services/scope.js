'use strict';
const { pool } = require('../db');

/** Ids de un departamento y todos sus descendientes. */
async function descendants(deptId) {
  const [rows] = await pool.query('SELECT id, parent_id FROM departments');
  const kids = new Map();
  for (const r of rows) kids.set(r.parent_id, [...(kids.get(r.parent_id) || []), r.id]);
  const out = [];
  const stack = [Number(deptId)];
  while (stack.length) {
    const id = stack.pop();
    if (out.includes(id)) continue;
    out.push(id);
    stack.push(...(kids.get(id) || []));
  }
  return out;
}

/**
 * Alcance del usuario del panel: null = toda la empresa; arreglo de ids de departamento = solo esos
 * (jefe de área: su departamento y los de abajo). Un jefe sin departamento no ve nada.
 */
async function scopeOf(admin) {
  if (!admin || admin.role !== 'manager') return null;
  const [rows] = await pool.query('SELECT department_id FROM admins WHERE id = ? AND active = 1', [admin.id]);
  const dep = rows[0] && rows[0].department_id;
  return dep ? descendants(dep) : [];
}

/** Condición SQL para filtrar empleados (alias e) por el alcance. Devuelve [sql, args]. */
function scopeSql(scope, alias = 'e') {
  if (scope === null) return ['1=1', []];
  if (!scope.length) return ['1=0', []];
  return [`${alias}.department_id IN (?)`, [scope]];
}

async function employeeInScope(scope, employeeId) {
  if (scope === null) return true;
  const [sql, args] = scopeSql(scope, 'e');
  const [r] = await pool.query(`SELECT e.id FROM employees e WHERE e.id = ? AND ${sql}`, [employeeId, ...args]);
  return r.length > 0;
}

module.exports = { descendants, scopeOf, scopeSql, employeeInScope };
