'use strict';
const writeXlsx = require('write-excel-file/node');

/** CSV con BOM (Excel lo abre con acentos) y protección contra inyección de fórmulas. */
function rowsToCsv(rows, emptyHeader = 'Sin datos') {
  const cols = rows.length ? Object.keys(rows[0]) : [emptyHeader];
  const esc = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s) && isNaN(Number(s))) s = `'${s}`;
    return /[",\n;\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\r\n');
}

/** [[nombreHoja, filas[]], ...] -> Buffer .xlsx (valores con tipo explícito: nunca se evalúan como fórmula). */
async function sheetsToXlsx(sheetDefs) {
  const sheets = sheetDefs.map(([name, rows]) => {
    const cols = rows.length ? Object.keys(rows[0]) : ['Sin datos en el rango'];
    const head = cols.map((c) => ({ value: c, type: String, fontWeight: 'bold', textColor: '#FFFFFF', backgroundColor: '#1F2937' }));
    const body = rows.map((r) => cols.map((c) => {
      const v = r[c];
      if (v == null || v === '') return null;
      return typeof v === 'number' && Number.isFinite(v) ? { value: v, type: Number } : { value: String(v), type: String };
    }));
    return {
      sheet: name.slice(0, 31),
      data: [head, ...body],
      columns: cols.map((c) => ({ width: Math.max(14, Math.min(60, c.length + 4)) })),
      stickyRowsCount: 1,
      ...(rows.length ? { autoFilter: { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: cols.length } } } : {}),
    };
  });
  return writeXlsx(sheets).toBuffer();
}

module.exports = { rowsToCsv, sheetsToXlsx };
