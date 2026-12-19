'use strict';
// Histórico de reportes gerenciales (cierres inalterables), cumplimiento normativo, descansos/prima dominical y registro de jornada.
(() => {
  const { $, h, api, state, isAdmin, fmtDT, hrs, toast, formDialog, infoDialog, table, badge, go, loadLists, VIEWS, deptOptions, empOptions, selectEl, todayLocal, addDaysStr } = window.CC;

  const monthStart = (d) => `${d.slice(0, 7)}-01`;
  const lastDayOfPrevMonth = (today) => addDaysStr(monthStart(today), -1);
  function presets(today) {
    const yest = addDaysStr(today, -1);
    const prevEnd = lastDayOfPrevMonth(today);
    // quincena anterior cerrada
    const day = Number(today.slice(8, 10));
    const ym = today.slice(0, 7);
    const q = day > 15 ? { from: `${ym}-01`, to: `${ym}-15`, kind: 'quincenal' } : { from: `${prevEnd.slice(0, 7)}-16`, to: prevEnd, kind: 'quincenal' };
    // semana anterior (lunes a domingo)
    const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // 0=lunes
    const wkEnd = addDaysStr(today, -dow - 1);
    return [
      { label: 'Quincena anterior', ...q },
      { label: 'Mes anterior', from: monthStart(prevEnd), to: prevEnd, kind: 'mensual' },
      { label: 'Semana anterior', from: addDaysStr(wkEnd, -6), to: wkEnd, kind: 'semanal' },
      { label: 'Hasta ayer (personalizado)', from: addDaysStr(yest, -13), to: yest, kind: 'personalizado' },
    ];
  }

  const download = (url) => { const a = h('a', { href: url }); document.body.append(a); a.click(); a.remove(); };
  const mins = (m) => hrs(m || 0);

  // ------------------------------------------------------------ Cierres (histórico)
  VIEWS.closures = async () => {
    await loadLists();
    const deptSel = selectEl(deptOptions('Toda la empresa'), '');
    const out = h('div'); const trend = h('div');
    const load = async () => {
      const rows = await api('GET', '/api/closures');
      const tr = await api('GET', `/api/closures/trend${deptSel.value ? '?department_id=' + deptSel.value : ''}`);
      renderTrend(trend, tr);
      out.replaceChildren(table([
        { label: '#', key: 'id' },
        { label: 'Reporte', render: (r) => h('div', null, r.label, r.voided ? h('div', null, badge('Anulado', 'bad')) : null) },
        { label: 'Periodo', render: (r) => `${r.from_date} → ${r.to_date}` },
        { label: 'Alcance', key: 'department' },
        { label: 'Personas', num: true, key: 'employees_n' },
        { label: 'Horas trab.', num: true, render: (r) => r.total ? mins(r.total.workedMin) : '' },
        { label: 'Horas extra', num: true, render: (r) => r.total ? mins(r.total.overtimeMin) : '' },
        { label: 'Generado', render: (r) => h('div', { style: 'font-size:.85rem' }, fmtDT(r.generated_at), h('div', { class: 'muted' }, r.generated_by || '')) },
        { label: 'Huella', render: (r) => h('code', { title: r.hash }, r.hash.slice(0, 10)) },
        { label: '', render: (r) => h('button', { class: 'small', onclick: () => detail(r.id) }, 'Abrir') },
      ], rows, { empty: 'Aún no hay cierres. Genera el primero con el periodo recién terminado.' }));
    };
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Reportes gerenciales (histórico)'), isAdmin() ? h('button', { class: 'primary', onclick: () => createDialog(load) }, '+ Generar cierre') : null),
      h('div', { class: 'note' }, 'Cada cierre es una fotografía inalterable del periodo: se guarda con una huella SHA-256 y no se puede editar ni borrar, solo anular con motivo. Sirve como evidencia ante una inspección laboral, aunque después se corrijan checadas. La verificación recalcula la huella, revisa los sellos de las checadas y muestra qué cambió desde entonces.'),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, h('label', null, 'Tendencia de'), deptSel)),
      trend, out);
    deptSel.addEventListener('change', async () => renderTrend(trend, await api('GET', `/api/closures/trend${deptSel.value ? '?department_id=' + deptSel.value : ''}`)));
    await load();
  };

  function renderTrend(box, data) {
    const pts = data.filter((d) => d.total);
    if (pts.length < 2) { box.replaceChildren(); return; }
    const max = Math.max(1, ...pts.map((p) => p.total.workedMin));
    box.replaceChildren(h('div', { class: 'card', style: 'margin-bottom:1rem' }, h('strong', null, 'Horas trabajadas por cierre'),
      h('div', { class: 'bars' }, pts.map((p) => h('div', { class: 'bar-col', title: `${p.label}: ${mins(p.total.workedMin)} h trabajadas, ${mins(p.total.overtimeMin)} h extra` },
        h('div', { class: 'bar-val' }, mins(p.total.workedMin)),
        h('div', { class: 'bar', style: `height:${Math.max(3, Math.round((p.total.workedMin / max) * 100))}px` }),
        h('div', { class: 'bar-lbl' }, p.to_date.slice(5)))))));
  }

  function createDialog(done) {
    const today = todayLocal();
    const ps = presets(today);
    formDialog({
      title: 'Generar cierre de periodo',
      submitLabel: 'Generar y guardar',
      fields: [
        { name: 'preset', label: 'Periodo sugerido (puedes cambiar las fechas)', type: 'select', value: 0, options: ps.map((p, i) => ({ value: i, label: `${p.label}: ${p.from} → ${p.to}` })) },
        { name: 'from', label: 'Desde', type: 'date', value: ps[0].from, required: true },
        { name: 'to', label: 'Hasta (anterior a hoy)', type: 'date', value: ps[0].to, required: true },
        { name: 'department_id', label: 'Alcance', type: 'select', value: '', options: deptOptions('Toda la empresa') },
        { name: 'label', label: 'Nombre (opcional)', maxlength: 120 },
        { name: 'notes', label: 'Notas (opcional)', maxlength: 255 },
      ],
      onSubmit: async (v) => {
        const p = ps[Number(v.preset)] || {};
        const kind = (p.from === v.from && p.to === v.to) ? p.kind : 'personalizado';
        const r = await api('POST', '/api/closures', { from: v.from, to: v.to, department_id: v.department_id, label: v.label, notes: v.notes, kind });
        toast(`Cierre #${r.id} guardado. Huella ${r.hash.slice(0, 12)}…`);
        done();
      },
    });
    const sel = document.getElementById('f_preset');
    if (sel) sel.addEventListener('change', () => { const p = ps[Number(sel.value)]; if (p) { document.getElementById('f_from').value = p.from; document.getElementById('f_to').value = p.to; } });
  }

  async function detail(id) {
    const c = await api('GET', `/api/closures/${id}`);
    const d = c.data; const t = d.summary.total;
    const verifyBox = h('div');
    $('main').replaceChildren(
      h('div', { class: 'toolbar no-print' }, h('h2', null, `Cierre #${c.id} · ${c.label}`), h('button', { onclick: () => go('closures') }, '← Volver'), h('button', { onclick: () => window.print() }, 'Imprimir / PDF'),
        h('button', { onclick: () => download(`/api/closures/${id}/export?format=xlsx`) }, 'Excel'),
        h('button', { onclick: () => download(`/api/closures/${id}/export?format=csv&sheet=registry`) }, 'CSV registro'),
        h('button', { onclick: () => download(`/api/closures/${id}/export?format=json`) }, 'JSON'),
        h('button', { class: 'primary', onclick: () => verify(id, verifyBox) }, 'Verificar integridad'),
        isAdmin() && !c.voided ? h('button', { class: 'danger', onclick: () => voidIt(c) }, 'Anular') : null),
      c.voided ? h('div', { class: 'note warn' }, `Cierre ANULADO: ${c.voided_reason}`) : null,
      h('div', { class: 'card' },
        h('div', null, h('strong', null, d.meta.employer.name || ''), d.meta.employer.rfc ? `  ·  RFC ${d.meta.employer.rfc}` : ''),
        h('div', { class: 'muted' }, `Periodo ${d.meta.from} a ${d.meta.to} · ${d.meta.department} · ${c.employees_n} persona(s) · generado ${fmtDT(d.meta.generated_at)} por ${d.meta.generated_by} (${d.meta.tz})`),
        h('div', { class: 'muted' }, 'Huella SHA-256: ', h('code', null, c.hash)), c.notes ? h('div', null, `Notas: ${c.notes}`) : null),
      verifyBox,
      h('h3', null, 'Resumen por departamento'),
      table(summaryCols(), [...d.summary.departments, { ...t, _class: 'total-row' }]),
      h('h3', null, 'Por persona'),
      table([
        { label: 'Persona', render: (e) => `${e.code} · ${e.name}` }, { label: 'Departamento', key: 'department' },
        { label: 'Trabajadas', num: true, render: (e) => mins(e.totals.workedMin) }, { label: 'Extra', num: true, render: (e) => mins(e.totals.overtimeMin) },
        { label: 'Dobles', num: true, render: (e) => mins(e.totals.otDoubleMin) }, { label: 'Triples', num: true, render: (e) => mins(e.totals.otTripleMin) },
        { label: 'Retardo', num: true, render: (e) => `${e.totals.lateMin} min` },
      ], d.employees),
      h('h3', null, 'Descansos, domingos y festivos'),
      table(laborCols((l) => ({ code: l.code, name: l.name })), d.labor, { empty: 'Sin datos' }),
      h('h3', null, 'Parámetros legales aplicados'),
      table([{ label: 'Año', key: 'year' }, { label: 'Jornada semanal máx. (h)', num: true, key: 'weekly_max_hours' }, { label: 'Extra dobles/sem.', num: true, key: 'ot_double_weekly' }, { label: 'Extra triples/sem.', num: true, key: 'ot_triple_weekly' }, { label: 'Nota', key: 'note' }], d.legal, { empty: 'Sin parámetros' }));
  }

  function summaryCols() {
    return [
      { label: 'Departamento', render: (r) => h('strong', null, r.department) }, { label: 'Personas', num: true, key: 'employees' },
      { label: 'Trabajadas', num: true, render: (r) => mins(r.workedMin) }, { label: 'Extra', num: true, render: (r) => mins(r.overtimeMin) },
      { label: 'Dobles', num: true, render: (r) => mins(r.otDoubleMin) }, { label: 'Triples', num: true, render: (r) => mins(r.otTripleMin) },
      { label: 'Excede lo legal', num: true, render: (r) => mins(r.otIllegalMin) }, { label: 'Retardo (min)', num: true, key: 'lateMin' },
      { label: 'Sem. ok / adv. / no', render: (r) => `${r.weeksOk} / ${r.weeksWarn} / ${r.weeksFail}` },
      { label: 'Domingos', num: true, key: 'sundays' }, { label: 'Festivos', num: true, key: 'holidays' },
      { label: 'Sem. sin descanso', num: true, key: 'weeksWithoutRest' }, { label: 'Faltas', num: true, key: 'absences' },
      { label: 'Vac.', num: true, key: 'vacationDays' }, { label: 'Permisos', num: true, key: 'permitDays' }, { label: 'Incap.', num: true, key: 'sickDays' },
    ];
  }

  function laborCols(who) {
    return [
      { label: 'Persona', render: (l) => { const w = who(l); return `${w.code} · ${w.name}`; } },
      { label: 'Domingos trabajados (prima 25 %, art. 71)', render: (l) => l.sundays.join(', ') || '—' },
      { label: 'Festivos trabajados (pago triple, art. 75)', render: (l) => l.holidays.map((x) => `${x.date} ${x.name}`).join(', ') || '—' },
      { label: 'Descanso semanal trabajado (art. 73)', render: (l) => l.restDays.join(', ') || '—' },
      { label: 'Semanas sin descanso (art. 69)', render: (l) => l.weeksWithoutRest.length ? badge(l.weeksWithoutRest.join(', '), 'bad') : '—' },
      { label: 'Faltas sin justificar', render: (l) => l.absences.length ? badge(`${l.absences.length}: ${l.absences.slice(0, 6).join(', ')}${l.absences.length > 6 ? '…' : ''}`, 'warn') : '—' },
      { label: 'Vac. / perm. / incap.', render: (l) => `${l.incidentDays.vacaciones} / ${l.incidentDays.permiso} / ${l.incidentDays.incapacidad}` },
    ];
  }

  async function verify(id, box) {
    box.replaceChildren(h('p', { class: 'muted' }, 'Verificando…'));
    try {
      const v = await api('POST', `/api/closures/${id}/verify`);
      box.replaceChildren(h('div', { class: 'card', style: 'margin:1rem 0' },
        h('div', null, v.hashOk ? badge('Huella íntegra: el cierre no ha sido alterado', 'ok') : badge('HUELLA NO COINCIDE: el cierre fue modificado', 'bad')),
        h('div', { class: 'muted', style: 'margin-top:.4em' }, `Sellos de checadas del periodo: ${v.seals.ok} correctos de ${v.seals.total}; ${v.seals.unsealed} sin sello (anteriores a esta versión); `,
          v.seals.tampered ? badge(`${v.seals.tampered} ALTERADAS`, 'bad') : '0 alteradas'),
        v.drift.length
          ? h('div', null, h('p', null, badge(`${v.drift.length} diferencia(s) contra el cálculo actual`, 'warn'), ' Las checadas o incidencias cambiaron después del cierre; el cierre conserva los datos originales.'),
            table([{ label: 'Persona', key: 'employee' }, { label: 'Concepto', key: 'field' }, { label: 'En el cierre', key: 'stored' }, { label: 'Hoy', key: 'live' }], v.drift))
          : h('p', { class: 'muted' }, 'El cálculo actual coincide con el cierre.')));
    } catch (e) { box.replaceChildren(h('div', { class: 'error' }, e.message)); }
  }

  function voidIt(c) {
    formDialog({ title: `Anular cierre #${c.id}`, submitLabel: 'Anular', fields: [{ name: 'reason', label: 'Motivo (queda en bitácora; el cierre se conserva como anulado)', required: true, maxlength: 255 }],
      onSubmit: async (v) => { await api('POST', `/api/closures/${c.id}/void`, v); detail(c.id); } });
  }

  // ------------------------------------------------------------ Cumplimiento normativo
  VIEWS.compliance = async () => {
    const r = await api('GET', '/api/compliance');
    const ST = { ok: ['Cumple', 'ok'], warn: ['Atender', 'warn'], bad: ['Pendiente grave', 'bad'], info: ['Informativo', ''] };
    const groups = new Map();
    r.checks.forEach((c) => { if (!groups.has(c.area)) groups.set(c.area, []); groups.get(c.area).push(c); });
    const count = (s) => r.checks.filter((c) => c.status === s).length;
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Cumplimiento normativo'), h('button', { onclick: () => go('compliance') }, 'Revisar de nuevo')),
      h('div', { class: 'note warn' }, r.note),
      h('div', { class: 'row', style: 'margin-bottom:1rem' }, badge(`${count('ok')} cumplen`, 'ok'), badge(`${count('warn')} por atender`, 'warn'), badge(`${count('bad')} graves`, 'bad'), h('span', { class: 'muted' }, `Revisado ${fmtDT(r.generated_at)} · ${r.headcount} persona(s) activa(s)`)),
      ...[...groups].map(([area, list]) => h('div', { style: 'margin-bottom:1.2rem' }, h('h3', null, area),
        ...list.map((c) => h('div', { class: 'card', style: 'margin-bottom:.6rem' },
          h('div', null, badge(...ST[c.status]), '  ', h('strong', null, c.title)),
          h('div', { style: 'margin-top:.3em' }, c.detail), c.action ? h('div', { class: 'muted', style: 'margin-top:.3em' }, `→ ${c.action}`) : null)))),
      h('h3', null, 'Fuentes consultadas'), h('ul', null, r.sources.map((s) => h('li', { class: 'muted' }, s))),
      h('p', { class: 'muted' }, 'Multas por incumplir el registro: de 250 a 5,000 UMA por cada infracción (art. 994 fr. IV Bis LFT, según las fuentes consultadas).'));
  };

  // ------------------------------------------------------------ Descansos y prima dominical
  VIEWS.labor = async () => {
    await loadLists();
    const today = todayLocal();
    const from = h('input', { type: 'date', value: addDaysStr(today, -13) });
    const to = h('input', { type: 'date', value: addDaysStr(today, -1) });
    const dept = selectEl(deptOptions('Todos los departamentos'), '');
    const out = h('div');
    const run = async () => {
      out.replaceChildren(h('p', { class: 'muted' }, 'Calculando…'));
      try {
        const q = new URLSearchParams({ from: from.value, to: to.value }); if (dept.value) q.set('department_id', dept.value);
        const r = await api('GET', `/api/reports/labor?${q}`);
        out.replaceChildren(
          h('h3', null, 'Resumen por departamento'), table(summaryCols(), [...r.summary.departments, { ...r.summary.total, _class: 'total-row' }]),
          h('h3', null, 'Por persona'), table(laborCols((l) => l.employee), r.employees, { empty: 'Sin personas' }),
          h('p', { class: 'muted' }, `Festivos en el periodo: ${r.holidays.length ? r.holidays.map((x) => `${x.date} ${x.name}`).join('; ') : 'ninguno'}.`));
      } catch (e) { out.replaceChildren(h('div', { class: 'error' }, e.message)); }
    };
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Descansos, domingos y festivos')),
      h('div', { class: 'note' }, 'Art. 69: un día de descanso por cada seis trabajados. Art. 71: prima dominical de 25 % mínimo. Art. 73: quien trabaja su descanso semanal cobra doble además del salario del día. Art. 75: festivo trabajado se paga triple. Este reporte señala los días sobre los que hay que calcular esos pagos; el monto depende del salario, que este sistema no maneja.'),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, h('label', null, 'Desde'), from), h('div', { class: 'field' }, h('label', null, 'Hasta'), to), h('div', { class: 'field' }, h('label', null, 'Departamento'), dept), h('button', { class: 'primary', onclick: run }, 'Generar')), out);
    await run();
  };

  // ------------------------------------------------------------ Registro electrónico de jornada
  VIEWS.registry = async () => {
    await loadLists();
    const today = todayLocal();
    const from = h('input', { type: 'date', value: addDaysStr(today, -13) });
    const to = h('input', { type: 'date', value: addDaysStr(today, -1) });
    const dept = selectEl(deptOptions('Todos los departamentos'), '');
    const emp = selectEl([{ value: '', label: 'Todas las personas' }, ...empOptions(false)], '');
    const exempt = h('input', { type: 'checkbox' });
    const out = h('div'); const links = h('div', { class: 'toolbar' });
    const qs = () => { const q = new URLSearchParams({ from: from.value, to: to.value }); if (dept.value) q.set('department_id', dept.value); if (emp.value) q.set('employee_id', emp.value); if (exempt.checked) q.set('include_exempt', '1'); return q; };
    const run = async () => {
      out.replaceChildren(h('p', { class: 'muted' }, 'Calculando…'));
      try {
        const r = await api('GET', `/api/reports/registry?${qs()}`);
        links.replaceChildren(h('a', { href: `/api/reports/registry?${qs()}&format=csv` }, '⬇ CSV'), h('a', { href: `/api/reports/registry?${qs()}&format=json` }, '⬇ JSON'),
          h('button', { onclick: () => window.print() }, 'Imprimir / PDF'));
        const rows = r.registros;
        out.replaceChildren(
          h('div', { class: 'card' }, h('strong', null, r.patron.nombre || '(sin razón social: captúrala en Configuración)'), r.patron.rfc ? `  ·  RFC ${r.patron.rfc}` : '',
            h('div', { class: 'muted' }, `Periodo ${r.periodo.desde} a ${r.periodo.hasta} · ${rows.length} registro(s) diario(s) · ${r.fundamento}`)),
          table([
            { label: 'Fecha', key: 'fecha' }, { label: 'No.', key: 'trabajador_no' }, { label: 'Trabajador', key: 'trabajador_nombre' }, { label: 'CURP', render: (x) => h('code', null, x.trabajador_curp) },
            { label: 'Puesto', key: 'trabajador_puesto' }, { label: 'Inicio', key: 'hora_inicio' }, { label: 'Fin', key: 'hora_fin' },
            { label: 'Ordinarias', num: true, key: 'horas_ordinarias' }, { label: 'Extra', num: true, key: 'horas_extra' }, { label: 'Comida (min)', num: true, key: 'descanso_comida_min' },
            { label: 'Incidencias', key: 'incidencias' },
          ], rows.slice(0, 500), { empty: 'Sin registros en el periodo.' }),
          rows.length > 500 ? h('p', { class: 'muted' }, `Se muestran 500 de ${rows.length}. La descarga incluye todos.`) : null);
      } catch (e) { out.replaceChildren(h('div', { class: 'error' }, e.message)); }
    };
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Registro electrónico de jornada')),
      h('div', { class: 'note' }, 'Contiene los datos que piden las disposiciones del registro (art. 132 fr. XXXIV LFT): patrón, trabajador, CURP, puesto, hora de inicio y fin, horas ordinarias y extra, descanso e incidencias. Debe conservarse mientras dure la relación laboral y un año más, y entregarse a la autoridad en formato estructurado (CSV o JSON) y legible (PDF con “Imprimir”). Las personas exentas se omiten salvo que lo marques.'),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, h('label', null, 'Desde'), from), h('div', { class: 'field' }, h('label', null, 'Hasta'), to), h('div', { class: 'field' }, h('label', null, 'Departamento'), dept), h('div', { class: 'field' }, h('label', null, 'Persona'), emp),
        h('label', { class: 'inline' }, exempt, ' Incluir exentas'), h('button', { class: 'primary', onclick: run }, 'Generar')), links, out);
    await run();
  };
})();
