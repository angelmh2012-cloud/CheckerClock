'use strict';
// Incidencias, vacaciones (LFT art. 76-81), festivos (art. 74) y solicitudes de corrección.
(() => {
  const { $, h, api, state, canWrite, isAdmin, isManager, fmtDT, toast, formDialog, infoDialog, table, badge, go, loadLists, VIEWS, empOptions, selectEl, todayLocal } = window.CC;
  const canHR = () => canWrite() || isManager();

  const STATUS_BADGE = {
    pendiente: () => badge('Pendiente', 'warn'), aprobada: () => badge('Aprobada', 'ok'),
    rechazada: () => badge('Rechazada', 'bad'), cancelada: () => badge('Cancelada'),
    atendida: () => badge('Atendida', 'ok'),
  };
  const CAT = { vacaciones: 'Vacaciones', permiso: 'Permiso', incapacidad: 'Incapacidad', falta: 'Falta', otro: 'Otro' };

  // ------------------------------------------------------------ Incidencias
  VIEWS.incidents = async () => {
    await loadLists();
    const types = await api('GET', '/api/hr/incident-types');
    const statusSel = selectEl([{ value: '', label: 'Todos los estados' }, { value: 'pendiente', label: 'Pendientes' }, { value: 'aprobada', label: 'Aprobadas' }, { value: 'rechazada', label: 'Rechazadas' }, { value: 'cancelada', label: 'Canceladas' }], 'pendiente');
    const empSel = selectEl([{ value: '', label: 'Todas las personas' }, ...empOptions(false)], '');
    const typeSel = selectEl([{ value: '', label: 'Todos los tipos' }, ...types.map((t) => ({ value: t.id, label: t.name }))], '');
    const from = h('input', { type: 'date' });
    const to = h('input', { type: 'date' });
    const out = h('div');
    const load = async () => {
      const q = new URLSearchParams();
      if (statusSel.value) q.set('status', statusSel.value);
      if (empSel.value) q.set('employee_id', empSel.value);
      if (typeSel.value) q.set('type_id', typeSel.value);
      if (from.value) q.set('from', from.value);
      if (to.value) q.set('to', to.value);
      const rows = await api('GET', `/api/hr/incidents?${q}`);
      out.replaceChildren(table([
        { label: 'Persona', render: (r) => h('div', null, `${r.employee_code} · ${r.full_name}`, h('div', { class: 'muted', style: 'font-size:.8rem' }, r.department || '')) },
        { label: 'Tipo', render: (r) => h('div', null, r.type_name, h('div', { class: 'muted', style: 'font-size:.8rem' }, r.paid ? 'Con goce' : 'Sin goce')) },
        { label: 'Periodo', render: (r) => r.start_date === r.end_date ? r.start_date : `${r.start_date} → ${r.end_date}` },
        { label: 'Días', num: true, key: 'days' },
        { label: 'Estado', render: (r) => STATUS_BADGE[r.status]() },
        { label: 'Detalle', render: (r) => h('div', { style: 'font-size:.85rem' }, r.reason || '', r.reference ? h('div', { class: 'muted' }, `Folio: ${r.reference}`) : null,
          r.decision_note ? h('div', { class: 'muted' }, `Resolución: ${r.decision_note}`) : null, r.requested_by ? h('div', { class: 'muted' }, `Capturó: ${r.requested_by}`) : null) },
        { label: '', render: (r) => canHR() ? h('div', { class: 'cell-actions' },
          r.status === 'pendiente' ? [h('button', { class: 'small', onclick: () => decide(r, 'aprobada') }, 'Aprobar'), h('button', { class: 'small danger', onclick: () => decide(r, 'rechazada') }, 'Rechazar')] : null,
          isAdmin() && ['pendiente', 'aprobada'].includes(r.status) ? h('button', { class: 'small danger', onclick: () => cancelInc(r) }, 'Cancelar') : null) : null },
      ], rows, { empty: 'No hay incidencias con esos filtros.' }));
    };
    const decide = async (r, decision) => {
      if (decision === 'aprobada') { if (!confirm(`¿Aprobar ${r.type_name} de ${r.full_name} (${r.days} día(s))?`)) return; await api('POST', `/api/hr/incidents/${r.id}/decide`, { decision }); load(); return; }
      formDialog({ title: 'Rechazar incidencia', submitLabel: 'Rechazar', fields: [{ name: 'note', label: `Motivo del rechazo (${r.type_name} de ${r.full_name})`, required: true, maxlength: 255 }],
        onSubmit: async (v) => { await api('POST', `/api/hr/incidents/${r.id}/decide`, { decision, note: v.note }); load(); } });
    };
    const cancelInc = (r) => formDialog({ title: 'Cancelar incidencia', submitLabel: 'Cancelar incidencia', fields: [{ name: 'note', label: 'Motivo (queda en bitácora; la incidencia no se borra)', required: true, maxlength: 255 }],
      onSubmit: async (v) => { await api('POST', `/api/hr/incidents/${r.id}/cancel`, v); load(); } });

    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Incidencias'),
        isAdmin() ? h('button', { onclick: () => typesDialog(() => go('incidents')) }, 'Tipos de incidencia') : null,
        canHR() ? h('button', { class: 'primary', onclick: () => incidentForm(null, load) }, '+ Nueva incidencia') : null),
      h('div', { class: 'note' }, 'Vacaciones, permisos, incapacidades y faltas. Los días se calculan con el horario de cada persona, sin contar descansos ni festivos. Una incidencia aprobada justifica la ausencia en los reportes. Nada se borra: se cancela con motivo.'),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, h('label', null, 'Estado'), statusSel), h('div', { class: 'field' }, h('label', null, 'Persona'), empSel),
        h('div', { class: 'field' }, h('label', null, 'Tipo'), typeSel), h('div', { class: 'field' }, h('label', null, 'Desde'), from), h('div', { class: 'field' }, h('label', null, 'Hasta'), to), h('button', { onclick: load }, 'Buscar')),
      out);
    await load();
  };

  async function incidentForm(preset, reload) {
    const types = (await api('GET', '/api/hr/incident-types')).filter((t) => t.active);
    if (!state.employees.length) await loadLists();
    const wanted = preset && preset.type_category;
    const defType = (types.find((t) => t.category === wanted) || types[0] || {}).id;
    formDialog({
      title: 'Nueva incidencia',
      fields: [
        { name: 'employee_id', label: 'Persona', type: 'select', value: preset?.employee_id ?? '', options: empOptions() },
        { name: 'type_id', label: 'Tipo', type: 'select', value: defType, options: types.map((t) => ({ value: t.id, label: `${t.name} (${t.paid ? 'con goce' : 'sin goce'})` })) },
        { name: 'start_date', label: 'Desde', type: 'date', value: todayLocal(), required: true },
        { name: 'end_date', label: 'Hasta (inclusive)', type: 'date', value: todayLocal(), required: true },
        { name: 'reason', label: 'Motivo', maxlength: 255 },
        { name: 'reference', label: 'Folio o documento de soporte (p. ej. folio de incapacidad IMSS)', maxlength: 100 },
        ...(isAdmin() ? [{ name: 'approve', label: 'Aprobar de inmediato', type: 'checkbox', value: false }] : []),
      ],
      onSubmit: async (v) => {
        const r = await api('POST', '/api/hr/incidents', v);
        const msg = `Incidencia registrada (${r.days} día(s) laborable(s)).` + (r.warnings.length ? '\n\nAvisos:\n• ' + r.warnings.join('\n• ') : '');
        toast(msg);
        if (reload) reload(); else go('incidents');
      },
    });
  }

  async function typesDialog(done) {
    const types = await api('GET', '/api/hr/incident-types');
    const dlg = $('dlg');
    dlg.replaceChildren(h('h2', null, 'Tipos de incidencia'),
      table([{ label: 'Clave', render: (t) => h('code', null, t.code) }, { label: 'Nombre', key: 'name' }, { label: 'Categoría', render: (t) => CAT[t.category] },
        { label: 'Con goce', render: (t) => t.paid ? 'Sí' : 'No' }, { label: 'Estado', render: (t) => t.active ? badge('Activo', 'ok') : badge('Inactivo') },
        { label: '', render: (t) => h('button', { class: 'small', onclick: () => typeForm(t, done) }, 'Editar') }], types),
      h('div', { class: 'buttons' }, h('button', { onclick: () => dlg.close() }, 'Cerrar'), h('button', { class: 'primary', onclick: () => typeForm(null, done) }, '+ Nuevo tipo')));
    dlg.showModal();
  }
  function typeForm(t, done) {
    formDialog({
      title: t ? `Editar ${t.name}` : 'Nuevo tipo de incidencia',
      fields: [
        { name: 'code', label: 'Clave (2-10 letras o números)', value: t?.code, required: true, maxlength: 10 },
        { name: 'name', label: 'Nombre', value: t?.name, required: true, maxlength: 80 },
        { name: 'category', label: 'Categoría (determina cómo se reporta)', type: 'select', value: t?.category || 'permiso', options: Object.entries(CAT).map(([value, label]) => ({ value, label })) },
        { name: 'paid', label: 'Con goce de sueldo a cargo de la empresa', type: 'checkbox', value: t ? !!t.paid : true },
        ...(t ? [{ name: 'active', label: 'Activo', type: 'checkbox', value: !!t.active }] : []),
      ],
      onSubmit: async (v) => { if (t) await api('PUT', `/api/hr/incident-types/${t.id}`, v); else await api('POST', '/api/hr/incident-types', v); done(); },
    });
  }

  // ------------------------------------------------------------ Vacaciones
  VIEWS.vacations = async () => {
    const data = await api('GET', '/api/hr/vacations');
    const rows = data.rows;
    const cur = (r) => r.periods.find((p) => p.current);
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Vacaciones'), canHR() ? h('button', { class: 'primary', onclick: () => incidentForm({ type_category: 'vacaciones' }, () => go('vacations')) }, '+ Registrar vacaciones') : null),
      h('div', { class: 'note' }, `Saldo al ${data.asOf}. El derecho nace en cada aniversario (art. 76: 12 días el primer año, +2 por año hasta 20; después +2 cada cinco años). Debe concederse dentro de los seis meses siguientes (art. 81), no puede cambiarse por dinero (art. 79) y se paga prima vacacional de al menos 25 % (art. 80).`),
      table([
        { label: 'Persona', render: (r) => h('div', null, `${r.employee.code} · ${r.employee.name}`, h('div', { class: 'muted', style: 'font-size:.8rem' }, r.employee.department || '')) },
        { label: 'Ingreso', render: (r) => r.employee.hired_on || h('span', { class: 'muted' }, 'Sin fecha') },
        { label: 'Años', num: true, render: (r) => r.hired ? r.years : '—' },
        { label: 'Periodo actual', render: (r) => { const p = cur(r); return p ? `${p.taken} de ${p.entitled} días tomados` : (r.hired ? `Primer derecho el ${r.nextAnniversary} (${r.nextEntitlement} días)` : '—'); } },
        { label: 'Pendiente total', num: true, render: (r) => r.hired ? r.pendingTotal : '—' },
        { label: 'Alerta', render: (r) => r.overdueDays ? badge(`${r.overdueDays} día(s) fuera de plazo`, 'warn') : (r.pendingApproval ? badge(`${r.pendingApproval} por aprobar`) : '') },
        { label: '', render: (r) => h('div', { class: 'cell-actions' }, r.hired ? h('button', { class: 'small', onclick: () => vacDetail(r) }, 'Detalle') : null,
          canHR() && r.hired ? h('button', { class: 'small', onclick: () => incidentForm({ type_category: 'vacaciones', employee_id: r.employee.id }, () => go('vacations')) }, 'Registrar') : null) },
      ], rows, { empty: 'No hay personas en tu alcance.' }));
  };
  function vacDetail(r) {
    infoDialog(`Vacaciones de ${r.employee.name}`,
      h('p', { class: 'muted' }, `Ingreso ${r.employee.hired_on} · ${r.years} año(s) de servicio · siguiente aniversario ${r.nextAnniversary} (${r.nextEntitlement} días)`),
      table([
        { label: 'Año', num: true, key: 'period' }, { label: 'Nace', key: 'from' }, { label: 'Derecho', num: true, key: 'entitled' },
        { label: 'Tomados', num: true, key: 'taken' }, { label: 'Pendientes', num: true, key: 'pending' }, { label: 'Por aprobar', num: true, key: 'requested' },
        { label: 'Plazo (art. 81)', key: 'deadline' }, { label: '', render: (p) => p.overdue ? badge('Vencido', 'warn') : (p.pending === 0 ? badge('Completo', 'ok') : '') },
      ], r.periods, { empty: 'Aún no cumple su primer año.' }),
      h('div', { class: 'note', style: 'margin-top:1em' }, 'La prima vacacional (25 % mínimo) se calcula sobre los días de vacaciones efectivamente disfrutados.'));
    $('dlg').style.width = 'min(760px, 96vw)';
  }

  // ------------------------------------------------------------ Festivos
  VIEWS.holidays = async () => {
    const yearIn = h('input', { type: 'number', value: Number(todayLocal().slice(0, 4)), min: 2020, max: 2100, style: 'max-width:110px' });
    const out = h('div');
    const load = async () => {
      const rows = await api('GET', `/api/hr/holidays?year=${yearIn.value}`);
      out.replaceChildren(table([
        { label: 'Fecha', key: 'date' }, { label: 'Descripción', key: 'name' }, { label: 'Origen', render: (r) => r.source || '' },
        { label: '', render: (r) => isAdmin() ? h('button', { class: 'small danger', onclick: async () => { if (confirm(`¿Quitar ${r.name}?`)) { await api('DELETE', `/api/hr/holidays/${r.date}`); load(); } } }, 'Quitar') : null },
      ], rows, { empty: 'No hay festivos cargados para ese año. Usa “Generar art. 74”.' }));
    };
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Días de descanso obligatorio'),
        isAdmin() ? [h('button', { onclick: addHoliday }, '+ Agregar día'), h('button', { class: 'primary', onclick: async () => { const r = await api('POST', '/api/hr/holidays/generate', { year: Number(yearIn.value) }); toast(`Se agregaron ${r.added} día(s).`); load(); } }, 'Generar art. 74')] : null),
      h('div', { class: 'note' }, 'Art. 74 LFT: 1 de enero, primer lunes de febrero, tercer lunes de marzo, 1 de mayo, 16 de septiembre, tercer lunes de noviembre, 1 de octubre cada seis años (transmisión del Poder Ejecutivo), 25 de diciembre y la jornada electoral. Quien trabaja en estos días recibe pago triple (art. 75). Los festivos no se descuentan de las vacaciones ni cuentan como falta. La jornada electoral se captura a mano cuando se publica.'),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, h('label', null, 'Año'), yearIn), h('button', { onclick: load }, 'Ver')), out);
    yearIn.addEventListener('change', load);
    await load();
    function addHoliday() {
      formDialog({ title: 'Agregar día de descanso', fields: [{ name: 'date', label: 'Fecha', type: 'date', required: true }, { name: 'name', label: 'Descripción', required: true, maxlength: 100 }],
        onSubmit: async (v) => { await api('POST', '/api/hr/holidays', v); load(); } });
    }
  };

  // ------------------------------------------------------------ Solicitudes de corrección
  VIEWS.corrections = async () => {
    const statusSel = selectEl([{ value: 'pendiente', label: 'Pendientes' }, { value: '', label: 'Todas' }, { value: 'atendida', label: 'Atendidas' }, { value: 'rechazada', label: 'Rechazadas' }], 'pendiente');
    const out = h('div');
    const load = async () => {
      const rows = await api('GET', `/api/hr/corrections${statusSel.value ? '?status=' + statusSel.value : ''}`);
      out.replaceChildren(table([
        { label: 'Solicitada', render: (r) => fmtDT(r.requested_at) },
        { label: 'Persona', render: (r) => `${r.employee_code} · ${r.full_name}` },
        { label: 'Día a corregir', render: (r) => h('div', null, r.work_date, r.late ? h('div', null, badge('Fuera de plazo', 'warn')) : null) },
        { label: 'Qué pide', render: (r) => r.description },
        { label: 'Estado', render: (r) => STATUS_BADGE[r.status]() },
        { label: 'Respuesta', render: (r) => r.decision_note ? `${r.decision_note} (${r.decided_by || ''})` : '' },
        { label: '', render: (r) => (r.status === 'pendiente' && canHR()) ? h('div', { class: 'cell-actions' },
          h('button', { class: 'small', onclick: () => resolve(r, 'atendida') }, 'Atender'), h('button', { class: 'small danger', onclick: () => resolve(r, 'rechazada') }, 'Rechazar')) : null },
      ], rows, { empty: 'No hay solicitudes.' }));
    };
    const resolve = (r, status) => formDialog({
      title: status === 'atendida' ? 'Atender solicitud' : 'Rechazar solicitud', submitLabel: status === 'atendida' ? 'Marcar atendida' : 'Rechazar',
      fields: [{ name: 'note', label: status === 'atendida' ? 'Qué se hizo (p. ej. “Se capturó la salida de las 18:02 en Checadas”)' : 'Motivo del rechazo', required: true, maxlength: 255 }],
      onSubmit: async (v) => { await api('POST', `/api/hr/corrections/${r.id}/decide`, { status, note: v.note }); load(); },
    });
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Solicitudes de corrección')),
      h('div', { class: 'note' }, 'Las personas consultan sus registros en el checador con su CURP y PIN y piden corregir un día (art. 132 fr. XXXIV: dentro de los 15 días siguientes). Para corregir una checada usa “Captura manual” o “Anular” en Checadas, siempre con motivo, y luego marca la solicitud como atendida.'),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, h('label', null, 'Estado'), statusSel), h('button', { onclick: load }, 'Buscar')), out);
    await load();
  };
})();
