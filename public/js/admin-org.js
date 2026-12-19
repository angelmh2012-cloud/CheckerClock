'use strict';
// Organización: departamentos (jerarquía, responsable, horario predeterminado) y relojes (puntos de checado).
(() => {
  const { $, h, api, state, canWrite, fmtDT, toast, formDialog, infoDialog, table, badge, go, loadLists, VIEWS, deptOptions, empOptions } = window.CC;

  // ------------------------------------------------------------ Departamentos
  VIEWS.departments = async () => {
    await loadLists();
    const rows = state.departments;
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Departamentos'),
        canWrite() ? h('button', { class: 'primary', onclick: () => departmentForm() }, '+ Nuevo departamento') : null),
      h('div', { class: 'note' }, 'Los departamentos forman un árbol (por ejemplo Operaciones › Almacén). Un jefe de área ve y gestiona las incidencias de su departamento y de todos los que cuelgan de él. El horario predeterminado se asigna automáticamente a quien se da de alta en el departamento.'),
      table([
        { label: 'Clave', render: (d) => h('code', null, d.code) },
        { label: 'Nombre', render: (d) => h('span', { style: `padding-left:${d.depth * 1.4}em` }, d.depth ? '└ ' : '', d.name) },
        { label: 'Responsable', render: (d) => d.manager_name || h('span', { class: 'muted' }, '—') },
        { label: 'Horario predeterminado', render: (d) => d.default_schedule_name || h('span', { class: 'muted' }, '—') },
        { label: 'Personas', num: true, key: 'employees_n' },
        { label: 'Estado', render: (d) => d.active ? badge('Activo', 'ok') : badge('Inactivo') },
        { label: '', render: (d) => canWrite() ? h('div', { class: 'cell-actions' },
          h('button', { class: 'small', onclick: () => departmentForm(d) }, 'Editar'),
          d.default_schedule_id ? h('button', { class: 'small', onclick: () => applyDefault(d) }, 'Aplicar horario') : null,
          h('button', { class: 'small danger', onclick: () => deleteDepartment(d) }, 'Eliminar')) : null },
      ], rows, { empty: 'Aún no hay departamentos. Crea el primero con “Nuevo departamento”.' }));
  };

  function departmentForm(d) {
    const isNew = !d;
    formDialog({
      title: isNew ? 'Nuevo departamento' : `Editar ${d.name}`,
      fields: [
        { name: 'code', label: 'Clave (2-20 letras, números o guion)', value: d?.code, required: true, maxlength: 20, placeholder: 'OPS' },
        { name: 'name', label: 'Nombre', value: d?.name, required: true, maxlength: 100 },
        { name: 'parent_id', label: 'Depende de', type: 'select', value: d?.parent_id ?? '', options: deptOptions('— Nivel superior —').filter((o) => !d || String(o.value) !== String(d.id)) },
        { name: 'manager_employee_id', label: 'Responsable o jefe', type: 'select', value: d?.manager_employee_id ?? '', options: [{ value: '', label: '— Sin responsable —' }, ...empOptions()] },
        { name: 'default_schedule_id', label: 'Horario predeterminado', type: 'select', value: d?.default_schedule_id ?? '', options: [{ value: '', label: '— Ninguno —' }, ...state.schedules.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name }))] },
        ...(isNew ? [] : [{ name: 'active', label: 'Departamento activo', type: 'checkbox', value: !!d.active }]),
      ],
      onSubmit: async (v) => {
        const body = { ...v, code: v.code.trim().toUpperCase() };
        if (isNew) await api('POST', '/api/org/departments', body); else await api('PUT', `/api/org/departments/${d.id}`, body);
        go('departments');
      },
    });
  }

  async function applyDefault(d) {
    if (!confirm(`¿Asignar “${d.default_schedule_name}” a las personas activas de ${d.name} que todavía no tienen ningún horario?`)) return;
    try { const r = await api('POST', `/api/org/departments/${d.id}/apply-default-schedule`); toast(`Horario asignado a ${r.assigned} persona(s).`); go('departments'); } catch (e) { toast(e.message); }
  }
  async function deleteDepartment(d) {
    if (!confirm(`¿Eliminar el departamento “${d.name}”?`)) return;
    try { await api('DELETE', `/api/org/departments/${d.id}`); go('departments'); } catch (e) { toast(e.message); }
  }

  // ------------------------------------------------------------ Relojes
  VIEWS.clocks = async () => {
    const [rows, settings] = await Promise.all([api('GET', '/api/org/clocks'), api('GET', '/api/admin/settings')]);
    await loadLists();
    const req = (settings.find((s) => s.key === 'require_clock') || {}).value === '1';
    const presence = (c) => !c.active ? badge('Desactivado') : c.online ? badge('En línea', 'ok') : c.last_seen_at ? badge('Sin conexión', 'warn') : badge('Nunca activado', 'warn');
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Relojes (puntos de checado)'),
        canWrite() ? h('button', { class: 'primary', onclick: () => clockForm() }, '+ Nuevo reloj') : null),
      h('div', { class: 'note' }, 'Cada tablet o computadora que se use para checar se registra como un reloj con su propia clave. Cada checada guarda en qué reloj se hizo. ',
        req ? 'Ahora mismo solo se acepta checar desde relojes registrados.' : 'Ahora se acepta checar desde cualquier dispositivo; cuando todos tus relojes estén activados, activa “exigir reloj” en Configuración (require_clock = 1).'),
      table([
        { label: 'Clave', render: (c) => h('code', null, c.code) }, { label: 'Nombre', key: 'name' },
        { label: 'Ubicación', render: (c) => c.location || '' }, { label: 'Departamento', render: (c) => c.department || '' },
        { label: 'Estado', render: presence }, { label: 'Última conexión', render: (c) => fmtDT(c.last_seen_at) },
        { label: 'Checadas (7 días)', num: true, key: 'punches_7d' }, { label: 'Total', num: true, key: 'punches_total' },
        { label: '', render: (c) => canWrite() ? h('div', { class: 'cell-actions' },
          h('button', { class: 'small', onclick: () => clockForm(c) }, 'Editar'),
          h('button', { class: 'small', onclick: () => rotate(c) }, 'Nueva clave'),
          !c.punches_total ? h('button', { class: 'small danger', onclick: () => removeClock(c) }, 'Eliminar') : null) : null },
      ], rows, { empty: 'Aún no hay relojes. Registra el primero con “Nuevo reloj”.' }));
  };

  function clockForm(c) {
    const isNew = !c;
    formDialog({
      title: isNew ? 'Nuevo reloj' : `Editar ${c.name}`,
      fields: [
        { name: 'name', label: 'Nombre', value: c?.name, required: true, maxlength: 100, placeholder: 'Recepción' },
        { name: 'location', label: 'Ubicación', value: c?.location, maxlength: 150, placeholder: 'Planta baja, entrada principal' },
        { name: 'department_id', label: 'Departamento (opcional)', type: 'select', value: c?.department_id ?? '', options: deptOptions('— Ninguno —') },
        ...(isNew ? [] : [{ name: 'active', label: 'Reloj activo', type: 'checkbox', value: !!c.active }]),
      ],
      submitLabel: isNew ? 'Crear reloj' : 'Guardar',
      onSubmit: async (v) => {
        if (isNew) { const r = await api('POST', '/api/org/clocks', v); go('clocks'); setTimeout(() => showToken(v.name, r.token), 50); } else { await api('PUT', `/api/org/clocks/${c.id}`, v); go('clocks'); }
      },
    });
  }

  function showToken(name, token) {
    const url = `${location.origin}/?r=${token}`;
    const field = h('input', { value: url, readonly: true, onfocus: (e) => e.target.select() });
    const copy = h('button', { class: 'primary', onclick: async () => { try { await navigator.clipboard.writeText(url); copy.textContent = 'Copiado ✓'; } catch (e) { field.select(); } } }, 'Copiar enlace');
    infoDialog(`Activar “${name}”`,
      h('p', null, 'Abre este enlace una sola vez en el navegador del dispositivo que será el reloj. El dispositivo guarda su clave y ya no necesita el enlace:'),
      h('div', { class: 'field' }, field), h('div', null, copy),
      h('div', { class: 'note warn', style: 'margin-top:1em' }, 'La clave se muestra solo ahora (en la base de datos se guarda cifrada). Si la pierdes, genera una nueva con “Nueva clave”; el dispositivo anterior dejará de funcionar. Para usar la cámara en vivo el enlace debe ser HTTPS.'));
  }

  async function rotate(c) {
    if (!confirm(`¿Generar una clave nueva para “${c.name}”?\n\nEl dispositivo actual dejará de poder checar hasta que abras el enlace nuevo en él.`)) return;
    const r = await api('POST', `/api/org/clocks/${c.id}/rotate-token`);
    showToken(c.name, r.token); go('clocks');
  }
  async function removeClock(c) {
    if (!confirm(`¿Eliminar el reloj “${c.name}”? (Solo es posible si nunca tuvo checadas.)`)) return;
    try { await api('DELETE', `/api/org/clocks/${c.id}`); go('clocks'); } catch (e) { toast(e.message); }
  }
})();
