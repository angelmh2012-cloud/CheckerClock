'use strict';
(() => {
  // ------------------------------------------------------------ utilidades
  const $ = (id) => document.getElementById(id);
  /** Constructor de nodos seguro: todo el texto va como textContent (nunca innerHTML). */
  // replaceChildren con valores vacíos (null/false) no debe pintar la palabra "null"
  {
    const main = document.getElementById('main') || document.querySelector('main');
    if (main) { const orig = main.replaceChildren.bind(main); main.replaceChildren = (...k) => orig(...k.flat().filter((x) => x != null && x !== false)); }
  }
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const state = { user: null, tz: 'America/Mexico_City', view: 'status', employees: [], schedules: [], departments: [] };
  const canWrite = () => state.user && state.user.role === 'admin';
  const isAdmin = canWrite;
  const isManager = () => state.user && state.user.role === 'manager';
  const ROLE_LABEL = { admin: 'administrador', viewer: 'solo consulta', manager: 'jefe de área' };

  async function api(method, url, body) {
    const r = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && !url.includes('/auth/login')) { showLogin(); throw new Error('Sesión expirada'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Error del servidor');
    return data;
  }
  const fmtDT = (iso) => iso ? new Intl.DateTimeFormat('es-MX', { timeZone: state.tz, dateStyle: 'short', timeStyle: 'short', hour12: false }).format(new Date(iso)) : '—';
  const hrs = (min) => (Math.round((min / 60) * 100) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const DAYS = ['', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
  const DAY_S = ['', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const TYPE_LABEL = { ENTRADA: 'Entrada', SALIDA_COMIDA: 'Salida a comer', REGRESO_COMIDA: 'Regreso de comer', SALIDA: 'Salida' };
  const nowLocalInput = () => {
    const p = new Intl.DateTimeFormat('sv-SE', { timeZone: state.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    return p.replace(' ', 'T');
  };
  const todayLocal = () => nowLocalInput().slice(0, 10);
  const addDaysStr = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };

  function toast(msg) { alert(msg); }

  /** Diálogo de formulario genérico. fields: [{name,label,type,value,options,required,...}] */
  function formDialog({ title, fields, submitLabel = 'Guardar', extra, onSubmit }) {
    const dlg = $('dlg');
    const err = h('div', { class: 'error', role: 'alert' });
    const inputs = {};
    const fieldEls = fields.map((f) => {
      let input;
      if (f.type === 'select') {
        input = h('select', { id: 'f_' + f.name }, f.options.map((o) => h('option', { value: o.value, selected: String(o.value) === String(f.value) }, o.label)));
      } else if (f.type === 'checkbox') {
        input = h('input', { type: 'checkbox', id: 'f_' + f.name, checked: !!f.value });
      } else if (f.type === 'textarea') {
        input = h('textarea', { id: 'f_' + f.name, rows: 3 }, f.value || '');
      } else {
        input = h('input', { id: 'f_' + f.name, type: f.type || 'text', value: f.value ?? '', required: f.required, maxlength: f.maxlength, placeholder: f.placeholder, min: f.min, max: f.max, step: f.step, autocomplete: 'off' });
      }
      inputs[f.name] = input;
      if (f.type === 'checkbox') return h('div', { class: 'field' }, h('label', { class: 'check', for: 'f_' + f.name }, input, f.label));
      return h('div', { class: 'field' }, h('label', { for: 'f_' + f.name }, f.label), input, f.help ? h('div', { class: 'muted', style: 'font-size:.8rem;margin-top:.2em' }, f.help) : null);
    });
    const form = h('form', { method: 'dialog' }, h('h2', null, title), fieldEls, extra ? extra(inputs) : null, err,
      h('div', { class: 'buttons' },
        h('button', { type: 'button', onclick: () => dlg.close() }, 'Cancelar'),
        h('button', { class: 'primary', type: 'submit' }, submitLabel)));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      const values = {};
      for (const f of fields) values[f.name] = f.type === 'checkbox' ? inputs[f.name].checked : inputs[f.name].value;
      try { await onSubmit(values, inputs); dlg.close(); } catch (ex) { err.textContent = ex.message; }
    });
    dlg.replaceChildren(form);
    dlg.showModal();
  }

  function infoDialog(title, ...content) {
    const dlg = $('dlg');
    dlg.replaceChildren(h('h2', null, title), ...content, h('div', { class: 'buttons' }, h('button', { onclick: () => dlg.close() }, 'Cerrar')));
    dlg.showModal();
  }

  function table(cols, rows, { empty = 'Sin registros' } = {}) {
    if (!rows.length) return h('div', { class: 'card muted' }, empty);
    return h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, cols.map((c) => h('th', { class: c.num ? 'num' : '' }, c.label)))),
      h('tbody', null, rows.map((r) => h('tr', { class: r._class || '' }, cols.map((c) => h('td', { class: c.num ? 'num' : '' }, c.render ? c.render(r) : r[c.key])))))));
  }
  const badge = (text, kind) => h('span', { class: 'badge ' + (kind || '') }, text);

  // ------------------------------------------------------------ sesión
  function showLogin() {
    $('app-view').classList.add('hidden'); $('login-view').classList.remove('hidden');
    $('u').focus();
  }
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('login-error').textContent = '';
    try {
      await api('POST', '/api/auth/login', { username: $('u').value, password: $('p').value });
      $('p').value = '';
      await boot();
    } catch (err) { $('login-error').textContent = err.message; }
  });
  $('logout').addEventListener('click', async () => { await api('POST', '/api/auth/logout'); showLogin(); });

  // [id, etiqueta, restricción]: 'admin' = solo administrador; 'staff' = no disponible para jefes de área
  const NAV = [
    ['Operación', [['status', 'Resumen'], ['punches', 'Checadas'], ['incidents', 'Incidencias'], ['corrections', 'Solicitudes']]],
    ['Organización', [['employees', 'Personas'], ['departments', 'Departamentos'], ['schedules', 'Horarios', 'staff'], ['clocks', 'Relojes', 'staff']]],
    ['Normativa', [['vacations', 'Vacaciones'], ['holidays', 'Festivos', 'staff'], ['legal', 'Jornada legal', 'staff'], ['compliance', 'Cumplimiento STPS', 'staff']]],
    ['Reportes', [['reports', 'Horas y jornada'], ['labor', 'Descansos y pagos'], ['closures', 'Cierres e histórico'], ['registry', 'Registro de jornada', 'staff']]],
    ['Sistema', [['settings', 'Configuración', 'staff'], ['users', 'Usuarios', 'admin'], ['audit', 'Bitácora', 'admin']]],
  ];
  const navAllowed = (n) => !n[2] || (n[2] === 'admin' ? isAdmin() : !isManager());
  function renderNav() {
    const kids = [];
    for (const [group, items] of NAV) {
      const vis = items.filter(navAllowed);
      if (!vis.length) continue;
      kids.push(h('div', { class: 'nav-group' }, group));
      vis.forEach(([id, label]) => kids.push(h('button', { class: state.view === id ? 'active' : '', onclick: () => go(id) }, label)));
    }
    $('nav').replaceChildren(...kids);
  }
  async function go(view) { state.view = view; renderNav(); $('main').replaceChildren(h('p', { class: 'muted' }, 'Cargando…')); try { await VIEWS[view](); } catch (e) { $('main').replaceChildren(h('div', { class: 'error' }, e.message)); } }

  async function boot() {
    try {
      const me = await api('GET', '/api/auth/me');
      state.user = me.user; state.tz = me.tz;
    } catch (e) { showLogin(); return; }
    $('login-view').classList.add('hidden'); $('app-view').classList.remove('hidden');
    $('who').textContent = `${state.user.name} (${ROLE_LABEL[state.user.role]})${state.user.department ? ' · ' + state.user.department : ''}`;
    await go(state.view);
  }
  async function loadLists() {
    [state.employees, state.schedules, state.departments] = await Promise.all([
      api('GET', '/api/admin/employees'), api('GET', '/api/admin/schedules'), api('GET', '/api/org/departments')]);
  }

  // ------------------------------------------------------------ vistas
  const VIEWS = {};

  VIEWS.status = async () => {
    const [rows, pendInc, pendCor] = await Promise.all([
      api('GET', '/api/reports/status'), api('GET', '/api/hr/incidents?status=pendiente'), api('GET', '/api/hr/corrections?status=pendiente')]);
    const stateBadge = (s) => s === 'dentro' ? badge('Dentro', 'ok') : s === 'comiendo' ? badge('Comiendo', 'warn') : badge('Fuera');
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Quién está dentro'), h('button', { onclick: () => go('status') }, 'Actualizar')),
      (pendInc.length || pendCor.length) ? h('div', { class: 'note warn' }, 'Pendiente de atender: ',
        pendInc.length ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); go('incidents'); } }, `${pendInc.length} incidencia(s) por aprobar`) : null,
        pendInc.length && pendCor.length ? ' · ' : null,
        pendCor.length ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); go('corrections'); } }, `${pendCor.length} solicitud(es) de corrección`) : null) : null,
      h('div', { class: 'note' }, `Dentro: ${rows.filter((r) => r.state === 'dentro').length} · Comiendo: ${rows.filter((r) => r.state === 'comiendo').length} · Fuera: ${rows.filter((r) => r.state === 'fuera').length}`),
      table([
        { label: 'No.', key: 'employee_code' }, { label: 'Nombre', key: 'full_name' }, { label: 'Departamento', render: (r) => r.department || '' },
        { label: 'Estado', render: (r) => stateBadge(r.state) },
        { label: 'Última checada', render: (r) => r.punch_type ? `${TYPE_LABEL[r.punch_type]} · ${fmtDT(r.punched_at)}` : '—' },
      ], rows, { empty: 'Aún no hay personas registradas.' }));
  };

  // ---- Personas
  VIEWS.employees = async () => {
    await loadLists();
    const q = h('input', { type: 'search', placeholder: 'Buscar por nombre, número, CURP, puesto o departamento…', 'aria-label': 'Buscar personas' });
    const inactive = h('input', { type: 'checkbox' });
    const out = h('div');
    const draw = () => {
      const t = q.value.trim().toLowerCase();
      const rows = state.employees.filter((e) => (inactive.checked || e.active) && (!t || [e.employee_code, e.full_name, e.curp, e.department, e.job_title].join(' ').toLowerCase().includes(t)));
      out.replaceChildren(table([
        { label: 'No.', key: 'employee_code' }, { label: 'Nombre', key: 'full_name' }, { label: 'CURP', render: (r) => h('code', null, r.curp) },
        { label: 'Puesto', render: (r) => r.job_title || h('span', { class: 'muted' }, '—') },
        { label: 'Departamento', render: (r) => r.department || '' },
        { label: 'Horario actual', render: (r) => r.schedule_name || h('span', { class: 'muted' }, 'Sin horario') },
        { label: 'PIN', render: (r) => r.has_pin ? badge('Sí', 'ok') : badge('No') },
        { label: 'Estado', render: (r) => r.active ? badge('Activa', 'ok') : badge('Baja' + (r.ended_on ? ' ' + r.ended_on : '')) },
        { label: '', render: (r) => canWrite() ? h('div', { class: 'cell-actions' },
          h('button', { class: 'small', onclick: () => employeeForm(r) }, 'Editar'),
          h('button', { class: 'small', onclick: () => employeeSchedules(r) }, 'Horarios'),
          r.active ? h('button', { class: 'small', onclick: () => employeePin(r) }, 'PIN') : null) : null },
      ], rows, { empty: 'Sin resultados. Crea la primera persona con “Nueva persona”.' }));
    };
    q.addEventListener('input', draw); inactive.addEventListener('change', draw);
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Personas'),
        canWrite() ? h('button', { class: 'primary', onclick: () => employeeForm() }, '+ Nueva persona') : null),
      h('div', { class: 'row filters' }, h('div', { class: 'field' }, q), h('label', { class: 'check' }, inactive, 'Mostrar bajas')),
      isManager() ? h('div', { class: 'note' }, `Ves solo al personal de ${state.user.department || 'tu departamento'} y sus subdepartamentos.`) : null,
      out);
    draw();
  };
  function employeeForm(emp) {
    const isNew = !emp;
    const deptOpts = [{ value: '', label: '— Sin departamento —' }, ...state.departments.filter((d) => d.active || d.id === emp?.department_id)
      .map((d) => ({ value: d.id, label: `${'— '.repeat(d.depth)}${d.name}` }))];
    const fields = [
      { name: 'employee_code', label: 'Número de empleado', value: emp?.employee_code, required: true, maxlength: 30 },
      { name: 'curp', label: 'CURP', value: emp?.curp, required: true, maxlength: 18, help: 'Con la CURP se identifica la persona en el checador.' },
      { name: 'full_name', label: 'Nombre completo', value: emp?.full_name, required: true, maxlength: 150 },
      { name: 'job_title', label: 'Puesto', value: emp?.job_title, maxlength: 100, help: 'Dato que debe contener el registro electrónico de jornada.' },
      { name: 'department_id', label: 'Departamento', type: 'select', value: emp?.department_id ?? '', options: deptOpts },
      { name: 'hired_on', label: 'Fecha de ingreso', type: 'date', value: emp?.hired_on, help: 'Se usa para calcular antigüedad y vacaciones (art. 76 LFT).' },
    ];
    if (isNew) fields.push({ name: 'schedule_id', label: 'Horario inicial', type: 'select', value: '', options: [{ value: '', label: '— Horario predeterminado del departamento (si lo tiene) —' }, ...state.schedules.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name }))] });
    fields.push(
      { name: 'registry_exempt', label: 'Exceptuada del registro electrónico (p. ej. personal de confianza con autonomía de horario)', type: 'checkbox', value: !!emp?.registry_exempt },
      { name: 'registry_exempt_reason', label: 'Motivo de la excepción (obligatorio si está exceptuada)', value: emp?.registry_exempt_reason, maxlength: 255 });
    if (!isNew) fields.push(
      { name: 'active', label: 'Persona activa (desmarca para dar de baja)', type: 'checkbox', value: !!emp.active },
      { name: 'ended_on', label: 'Fecha de baja (si está dada de baja; el registro se conserva 1 año más)', type: 'date', value: emp.ended_on });
    formDialog({
      title: isNew ? 'Nueva persona' : 'Editar persona', fields,
      onSubmit: async (v) => {
        const body = { ...v, curp: v.curp.trim().toUpperCase(), department_id: v.department_id || undefined, schedule_id: v.schedule_id || undefined };
        if (isNew) await api('POST', '/api/admin/employees', body); else await api('PUT', `/api/admin/employees/${emp.id}`, body);
        go('employees');
      },
    });
  }
  async function employeePin(emp) {
    if (!confirm(`${emp.has_pin ? 'Esto reemplaza el PIN actual de' : 'Generar un PIN para'} ${emp.full_name}?\n\nCon el PIN la persona consulta sus registros y pide correcciones desde el checador.`)) return;
    const r = await api('POST', `/api/admin/employees/${emp.id}/pin`);
    infoDialog(`PIN de ${emp.full_name}`,
      h('p', null, 'Entrégalo en privado. Por seguridad solo se muestra ahora y no se puede volver a consultar:'),
      h('div', { class: 'pin-big' }, r.pin),
      h('p', { class: 'muted' }, 'Se bloquea 15 minutos tras 5 intentos fallidos. Si lo olvida, genera uno nuevo.'));
    go('employees');
  }
  async function employeeSchedules(emp) {
    const list = await api('GET', `/api/admin/employees/${emp.id}/schedules`);
    const dlg = $('dlg');
    const err = h('div', { class: 'error', role: 'alert' });
    const sel = h('select', null, state.schedules.filter((s) => s.active).map((s) => h('option', { value: s.id }, s.name)));
    const from = h('input', { type: 'date', value: todayLocal() });
    const to = h('input', { type: 'date' });
    const add = h('button', { class: 'primary', onclick: async () => {
      err.textContent = '';
      try { await api('POST', `/api/admin/employees/${emp.id}/schedules`, { schedule_id: Number(sel.value), valid_from: from.value, valid_to: to.value || undefined }); employeeSchedules(emp); go('employees'); } catch (e) { err.textContent = e.message; }
    } }, 'Asignar');
    dlg.replaceChildren(
      h('h2', null, `Horarios de ${emp.full_name}`),
      table([{ label: 'Horario', key: 'name' }, { label: 'Desde', key: 'valid_from' }, { label: 'Hasta', render: (r) => r.valid_to || 'Vigente' },
        { label: '', render: (r) => h('button', { class: 'small danger', onclick: async () => { if (confirm('¿Quitar esta asignación?')) { await api('DELETE', `/api/admin/employee-schedules/${r.id}`); employeeSchedules(emp); go('employees'); } } }, 'Quitar') }], list, { empty: 'Sin horarios asignados.' }),
      h('h3', { style: 'margin-top:1em' }, 'Asignar horario'),
      h('div', { class: 'note' }, 'El horario nuevo cierra automáticamente el anterior. Puedes usar fechas pasadas para corregir periodos ya checados.'),
      h('div', { class: 'field' }, h('label', null, 'Horario'), sel),
      h('div', { class: 'row' }, h('div', { class: 'field' }, h('label', null, 'Vigente desde'), from), h('div', { class: 'field' }, h('label', null, 'Hasta (opcional)'), to)),
      err, h('div', { class: 'buttons' }, h('button', { onclick: () => dlg.close() }, 'Cerrar'), add));
    if (!dlg.open) dlg.showModal();
  }

  // ---- Horarios
  VIEWS.schedules = async () => {
    await loadLists();
    const summary = (s) => {
      if (!s.days.length) return 'Sin días';
      const groups = new Map();
      s.days.forEach((d) => { const k = `${d.start_time}-${d.end_time}`; groups.set(k, [...(groups.get(k) || []), DAY_S[d.weekday]]); });
      return [...groups.entries()].map(([k, ds]) => `${ds.join(', ')} ${k}${k.split('-')[1] <= k.split('-')[0] ? ' (cruza medianoche)' : ''}`).join(' · ');
    };
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Horarios'), canWrite() ? h('button', { class: 'primary', onclick: () => scheduleForm() }, '+ Nuevo horario') : null),
      table([
        { label: 'Nombre', key: 'name' }, { label: 'Jornada', render: (s) => s.shift_type },
        { label: 'Comida', render: (s) => s.has_meal ? `${s.meal_minutes} min · ${s.meal_paid ? 'pagada' : 'no pagada'}` : 'Sin comida' },
        { label: 'Días y horas', render: summary }, { label: 'Tolerancia', render: (s) => `${s.tolerance_minutes} min` },
        { label: 'Estado', render: (s) => s.active ? badge('Activo', 'ok') : badge('Inactivo') },
        { label: '', render: (s) => canWrite() ? h('div', { class: 'cell-actions' }, h('button', { class: 'small', onclick: () => scheduleForm(s) }, 'Editar'),
          h('button', { class: 'small danger', onclick: async () => { if (confirm(`¿Eliminar el horario “${s.name}”?`)) { try { await api('DELETE', `/api/admin/schedules/${s.id}`); go('schedules'); } catch (e) { toast(e.message + '. Si ya fue usado, márcalo como inactivo.'); } } } }, 'Eliminar')) : null },
      ], state.schedules, { empty: 'Aún no hay horarios.' }));
  };
  function scheduleForm(s) {
    const isNew = !s;
    const dayRows = {};
    const grid = h('div', { class: 'days-grid' });
    for (let wd = 1; wd <= 7; wd++) {
      const d = s?.days.find((x) => x.weekday === wd);
      const on = h('input', { type: 'checkbox', checked: isNew ? wd <= 5 : !!d });
      const st = h('input', { type: 'time', value: d?.start_time || '09:00' });
      const en = h('input', { type: 'time', value: d?.end_time || '18:00' });
      dayRows[wd] = { on, st, en };
      grid.append(h('label', { class: 'check' }, on, DAY_S[wd]), st, en);
    }
    const extra = (inputs) => {
      const mealOn = () => { inputs.meal_minutes.disabled = !inputs.has_meal.checked; inputs.meal_paid.disabled = !inputs.has_meal.checked; };
      setTimeout(() => { inputs.has_meal.addEventListener('change', mealOn); mealOn(); }, 0);
      return h('div', null, h('label', null, 'Días laborables (entrada y salida)'), grid,
        h('div', { class: 'note' }, 'Si la hora de salida es menor o igual que la de entrada (ej. 22:00 → 05:00) el turno cruza la medianoche y las horas se cuentan al día de entrada. Un día sin marcar es descanso.'));
    };
    formDialog({
      title: isNew ? 'Nuevo horario' : 'Editar horario',
      fields: [
        { name: 'name', label: 'Nombre del horario', value: s?.name, required: true, maxlength: 100 },
        { name: 'shift_type', label: 'Tipo de jornada (define el límite diario: diurna 8 h, mixta 7.5 h, nocturna 7 h)', type: 'select', value: s?.shift_type || 'diurna', options: [{ value: 'diurna', label: 'Diurna (6:00–20:00)' }, { value: 'mixta', label: 'Mixta' }, { value: 'nocturna', label: 'Nocturna (20:00–6:00)' }] },
        { name: 'has_meal', label: 'Este horario tiene tiempo de comida (se checa salida y regreso)', type: 'checkbox', value: s ? !!s.has_meal : true },
        { name: 'meal_minutes', label: 'Minutos de comida', type: 'number', value: s?.meal_minutes ?? 60, min: 1, max: 240 },
        { name: 'meal_paid', label: 'La comida cuenta como tiempo trabajado (ej. no puede salir del centro de trabajo)', type: 'checkbox', value: !!s?.meal_paid },
        { name: 'tolerance_minutes', label: 'Tolerancia de entrada (minutos)', type: 'number', value: s?.tolerance_minutes ?? 10, min: 0, max: 120 },
        ...(isNew ? [] : [{ name: 'active', label: 'Horario activo', type: 'checkbox', value: !!s.active }]),
      ],
      extra,
      onSubmit: async (v) => {
        const days = [];
        for (let wd = 1; wd <= 7; wd++) { const r = dayRows[wd]; if (r.on.checked) days.push({ weekday: wd, start_time: r.st.value, end_time: r.en.value }); }
        const body = { ...v, days };
        if (isNew) await api('POST', '/api/admin/schedules', body); else await api('PUT', `/api/admin/schedules/${s.id}`, body);
        go('schedules');
      },
    });
  }

  // ---- Checadas
  VIEWS.punches = async () => {
    await loadLists();
    const today = todayLocal();
    const empSel = h('select', null, h('option', { value: '' }, 'Todas las personas'), state.employees.map((e) => h('option', { value: e.id }, `${e.employee_code} · ${e.full_name}`)));
    const from = h('input', { type: 'date', value: addDaysStr(today, -7) });
    const to = h('input', { type: 'date', value: today });
    const out = h('div');
    const load = async () => {
      const q = new URLSearchParams({ from: from.value, to: to.value });
      if (empSel.value) q.set('employee_id', empSel.value);
      const rows = await api('GET', `/api/admin/punches?${q}`);
      rows.forEach((r) => { r._class = r.voided ? 'voided' : ''; });
      out.replaceChildren(table([
        { label: 'Fecha y hora', render: (r) => fmtDT(r.punched_at) }, { label: 'No.', key: 'employee_code' }, { label: 'Nombre', key: 'full_name' },
        { label: 'Checada', render: (r) => TYPE_LABEL[r.punch_type] },
        { label: 'Origen', render: (r) => r.source === 'manual' ? badge('Manual · ' + (r.created_by || ''), 'warn') : (r.clock_name || 'Checador') },
        { label: 'Foto', render: (r) => r.has_photo ? h('button', { class: 'small', onclick: () => infoDialog('Foto de verificación', h('p', { class: 'muted' }, `${r.full_name} · ${fmtDT(r.punched_at)}`), h('img', { src: `/api/admin/punches/${r.id}/photo`, alt: 'Foto de verificación', style: 'max-width:100%;border-radius:8px' })) }, 'Ver') : (r.photo_requested ? badge('Sin foto', 'bad') : '') },
        { label: 'Nota', render: (r) => r.voided ? `ANULADA: ${r.voided_reason}` : (r.note || '') },
        { label: '', render: (r) => (!r.voided && canWrite()) ? h('button', { class: 'small danger', onclick: () => voidPunch(r, load) }, 'Anular') : null },
      ], rows, { empty: 'No hay checadas en el rango.' }));
    };
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Checadas'), canWrite() ? h('button', { class: 'primary', onclick: () => manualPunch(load) }, '+ Captura manual') : null),
      h('div', { class: 'row', style: 'margin-bottom:1rem' }, h('div', { class: 'field' }, h('label', null, 'Persona'), empSel), h('div', { class: 'field' }, h('label', null, 'Desde'), from), h('div', { class: 'field' }, h('label', null, 'Hasta'), to), h('button', { onclick: load }, 'Buscar')),
      out);
    await load();
  };
  function manualPunch(reload) {
    formDialog({
      title: 'Captura manual de checada',
      fields: [
        { name: 'employee_id', label: 'Persona', type: 'select', value: '', options: state.employees.filter((e) => e.active).map((e) => ({ value: e.id, label: `${e.employee_code} · ${e.full_name}` })) },
        { name: 'punch_type', label: 'Tipo', type: 'select', value: 'ENTRADA', options: Object.entries(TYPE_LABEL).map(([value, label]) => ({ value, label })) },
        { name: 'local_datetime', label: `Fecha y hora (${state.tz})`, type: 'datetime-local', value: nowLocalInput(), required: true },
        { name: 'reason', label: 'Motivo (obligatorio, queda en bitácora)', required: true, maxlength: 255 },
      ],
      onSubmit: async (v) => { await api('POST', '/api/admin/punches', v); reload(); },
    });
  }
  function voidPunch(r, reload) {
    formDialog({
      title: 'Anular checada', submitLabel: 'Anular',
      fields: [{ name: 'reason', label: `Motivo para anular ${TYPE_LABEL[r.punch_type]} de ${r.full_name} (${fmtDT(r.punched_at)})`, required: true, maxlength: 255 }],
      onSubmit: async (v) => { await api('POST', `/api/admin/punches/${r.id}/void`, v); reload(); },
    });
  }

  // ---- Reportes
  VIEWS.reports = async () => {
    await loadLists();
    const today = todayLocal();
    const empSel = h('select', null, h('option', { value: '' }, 'Todas las personas activas'), state.employees.map((e) => h('option', { value: e.id }, `${e.employee_code} · ${e.full_name}`)));
    const deptSel = selectEl(deptOptions('Todos los departamentos'), '');
    const from = h('input', { type: 'date', value: addDaysStr(today, -13) });
    const to = h('input', { type: 'date', value: today });
    const out = h('div');
    const links = h('div', { class: 'toolbar' });
    const qs = () => { const q = new URLSearchParams({ from: from.value, to: to.value }); if (empSel.value) q.set('employee_id', empSel.value); if (deptSel.value) q.set('department_id', deptSel.value); return q; };
    const run = async () => {
      out.replaceChildren(h('p', { class: 'muted' }, 'Calculando…'));
      try {
        const rep = await api('GET', `/api/reports/hours?${qs()}`);
        links.replaceChildren(
          h('a', { href: `/api/reports/hours?${qs()}&format=xlsx` }, '⬇ Excel (resumen + detalle)'),
          h('a', { href: `/api/reports/hours?${qs()}&format=csv&sheet=weekly` }, '⬇ CSV semanal'),
          h('a', { href: `/api/reports/hours?${qs()}&format=csv&sheet=daily` }, '⬇ CSV diario'));
        out.replaceChildren(h('div', { class: 'note' }, 'Los reportes se ajustan a semanas laborales completas porque los límites legales son semanales. Las horas de un turno que cruza la medianoche se cuentan al día de la entrada.'),
          ...rep.results.map(renderEmployeeReport));
        if (!rep.results.length) out.append(h('p', { class: 'muted' }, 'Sin personas para reportar.'));
      } catch (e) { out.replaceChildren(h('div', { class: 'error' }, e.message)); }
    };
    $('main').replaceChildren(h('div', { class: 'toolbar' }, h('h2', null, 'Reportes de horas y cumplimiento')),
      h('div', { class: 'row', style: 'margin-bottom:1rem' }, h('div', { class: 'field' }, h('label', null, 'Departamento'), deptSel), h('div', { class: 'field' }, h('label', null, 'Persona'), empSel), h('div', { class: 'field' }, h('label', null, 'Desde'), from), h('div', { class: 'field' }, h('label', null, 'Hasta'), to), h('button', { class: 'primary', onclick: run }, 'Generar')),
      links, out);
    await run();
  };
  function renderEmployeeReport(r) {
    const t = r.totals;
    const stBadge = (s) => s === 'ok' ? badge('Cumple', 'ok') : s === 'advertencia' ? badge('Advertencia', 'warn') : badge('No cumple', 'bad');
    const weekRows = r.weeks.map((w) => ({ ...w }));
    return h('div', { class: 'report-card' },
      h('h3', null, `${r.employee.employee_code} · ${r.employee.full_name}`, h('span', { class: 'muted', style: 'font-weight:400;font-size:.9rem' }, `  ${r.from} a ${r.to}`)),
      h('div', { class: 'muted', style: 'margin-bottom:.5em' }, `Total: ${hrs(t.workedMin)} h trabajadas · ${hrs(t.overtimeMin)} h extra (${hrs(t.otDoubleMin)} dobles, ${hrs(t.otTripleMin)} triples) · retardos ${t.lateMin} min`),
      r.anomalies.length ? h('ul', { class: 'alerts' }, r.anomalies.map((a) => h('li', null, `${fmtDT(a.at)}: ${a.text}`))) : null,
      table([
        { label: 'Semana', render: (w) => `${w.weekStart} → ${w.weekEnd}` }, { label: 'Tope', num: true, render: (w) => hrs(w.capMin) },
        { label: 'Trabajadas', num: true, render: (w) => hrs(w.workedMin) }, { label: 'Ordinarias', num: true, render: (w) => hrs(w.ordinaryMin) },
        { label: 'Extra', num: true, render: (w) => hrs(w.overtimeMin) }, { label: 'Dobles', num: true, render: (w) => hrs(w.otDoubleMin) },
        { label: 'Triples', num: true, render: (w) => hrs(w.otTripleMin) }, { label: 'Retardo', num: true, render: (w) => `${w.lateMin} min` },
        { label: 'Estado', render: (w) => h('div', null, stBadge(w.status), w.alerts.length ? h('ul', { class: 'alerts' }, w.alerts.map((a) => h('li', null, a))) : null) },
        { label: '', render: (w) => h('button', { class: 'small', onclick: () => weekDetail(r, w) }, 'Días') },
      ], weekRows, { empty: 'Sin checadas en el periodo.' }));
  }
  function weekDetail(r, w) {
    const hm = (iso) => iso ? new Intl.DateTimeFormat('es-MX', { timeZone: state.tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '—';
    infoDialog(`${r.employee.full_name} · semana ${w.weekStart}`, table([
      { label: 'Fecha', render: (d) => `${DAY_S[d.weekday]} ${d.date}` },
      { label: 'Entrada / salida', render: (d) => d.sessions.map((s) => `${hm(s.start)}→${hm(s.end)}`).join(' · ') },
      { label: 'Comida', num: true, render: (d) => `${d.sessions.reduce((a, s) => a + s.mealMin, 0)} min` },
      { label: 'Trab.', num: true, render: (d) => hrs(d.workedMin) }, { label: 'Extra', num: true, render: (d) => hrs(d.overtimeMin) },
      { label: 'Retardo', num: true, render: (d) => `${d.lateMin} min` },
      { label: 'Obs.', render: (d) => [...d.flags, ...d.sessions.flatMap((s) => s.flags)].join(' · ') },
    ], w.days));
    $('dlg').style.width = 'min(900px, 96vw)';
  }

  // ---- Jornada legal
  VIEWS.legal = async () => {
    const rows = await api('GET', '/api/admin/legal-params');
    $('main').replaceChildren(
      h('div', { class: 'toolbar' }, h('h2', null, 'Jornada laboral (reforma de 40 horas)'), canWrite() ? h('button', { onclick: () => legalForm() }, '+ Agregar año') : null),
      h('div', { class: 'note' }, 'Parámetros del decreto publicado en el DOF el 1 de mayo de 2026 (reducción gradual de 48 a 40 horas semanales entre 2026 y 2030). Son editables para que puedas verificarlos contra el texto oficial del DOF o ajustarlos si cambian las disposiciones. Este sistema es una herramienta de apoyo y no sustituye la asesoría de un abogado laboralista.'),
      table([
        { label: 'Año', key: 'year' }, { label: 'Jornada semanal máx.', num: true, render: (r) => `${r.weekly_max_hours} h` },
        { label: 'Extra al doble / sem.', num: true, render: (r) => `${r.ot_double_weekly} h` }, { label: 'Extra al triple / sem.', num: true, render: (r) => `${r.ot_triple_weekly} h` },
        { label: 'Extra máx. / día', num: true, render: (r) => `${r.ot_daily_max} h` },
        { label: 'Diaria diurna / mixta / nocturna', render: (r) => `${r.daily_diurna} / ${r.daily_mixta} / ${r.daily_nocturna} h` },
        { label: 'Máx. diario total', num: true, render: (r) => `${r.daily_absolute_max} h` },
        { label: 'Nota', key: 'note' },
        { label: '', render: (r) => canWrite() ? h('button', { class: 'small', onclick: () => legalForm(r) }, 'Editar') : null },
      ], rows));
  };
  function legalForm(r) {
    const nf = (name, label, value, step = '0.5') => ({ name, label, type: 'number', value, step, required: true, min: 0 });
    formDialog({
      title: r ? `Parámetros ${r.year}` : 'Agregar año',
      fields: [
        { name: 'year', label: 'Año', type: 'number', value: r?.year ?? '', required: true, min: 2020, max: 2100, step: '1' },
        nf('weekly_max_hours', 'Jornada ordinaria máxima semanal (h)', r?.weekly_max_hours ?? 40),
        nf('ot_double_weekly', 'Horas extra semanales al doble (h)', r?.ot_double_weekly ?? 12),
        nf('ot_triple_weekly', 'Horas extra semanales adicionales al triple (h)', r?.ot_triple_weekly ?? 4),
        nf('ot_daily_max', 'Máximo de horas extra por día (h)', r?.ot_daily_max ?? 4),
        nf('daily_diurna', 'Jornada diaria diurna (h)', r?.daily_diurna ?? 8), nf('daily_mixta', 'Jornada diaria mixta (h)', r?.daily_mixta ?? 7.5),
        nf('daily_nocturna', 'Jornada diaria nocturna (h)', r?.daily_nocturna ?? 7), nf('daily_absolute_max', 'Máximo diario total (jornada + extra) (h)', r?.daily_absolute_max ?? 12),
        { name: 'note', label: 'Nota', value: r?.note || '', maxlength: 255 },
      ],
      onSubmit: async (v) => { await api('PUT', `/api/admin/legal-params/${v.year}`, v); go('legal'); },
    });
  }

  // ---- Configuración
  VIEWS.settings = async () => {
    const rows = await api('GET', '/api/admin/settings');
    const inputs = {};
    const form = h('form', { class: 'card', style: 'max-width:640px' },
      rows.map((s) => { inputs[s.key] = h('input', { value: s.value, disabled: !isAdmin() }); return h('div', { class: 'field' }, h('label', null, `${s.description} (${s.key})`), inputs[s.key]); }),
      isAdmin() ? h('button', { class: 'primary' }, 'Guardar cambios') : null);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = {}; rows.forEach((s) => { body[s.key] = inputs[s.key].value; });
      try { await api('PUT', '/api/admin/settings', body); toast('Configuración guardada'); } catch (err) { toast(err.message); }
    });
    $('main').replaceChildren(h('div', { class: 'toolbar' }, h('h2', null, 'Configuración')),
      h('div', { class: 'note' }, 'La probabilidad de foto va de 0 (nunca) a 1 (siempre). Con 0.15 se pedirá foto aproximadamente en 1 de cada 7 checadas, al azar y decidido por el servidor.'), form);
  };

  // ---- Usuarios del panel
  VIEWS.users = async () => {
    const rows = await api('GET', '/api/admin/users');
    $('main').replaceChildren(h('div', { class: 'toolbar' }, h('h2', null, 'Usuarios del panel'), h('button', { class: 'primary', onclick: () => userForm() }, '+ Nuevo usuario')),
      table([{ label: 'Usuario', key: 'username' }, { label: 'Nombre', key: 'full_name' }, { label: 'Rol', render: (u) => ({ admin: 'Administrador', viewer: 'Solo consulta', manager: 'Jefe de área' })[u.role] },
        { label: 'Departamento', render: (u) => u.department || '' },
        { label: 'Estado', render: (u) => u.active ? badge('Activo', 'ok') : badge('Inactivo') }, { label: '', render: (u) => h('button', { class: 'small', onclick: () => userForm(u) }, 'Editar') }], rows));
  };
  async function userForm(u) {
    const isNew = !u;
    if (!state.departments.length) state.departments = await api('GET', '/api/org/departments');
    formDialog({
      title: isNew ? 'Nuevo usuario' : `Editar ${u.username}`,
      fields: [
        ...(isNew ? [{ name: 'username', label: 'Usuario', required: true, maxlength: 50 }] : []),
        { name: 'full_name', label: 'Nombre', value: u?.full_name, required: true, maxlength: 120 },
        { name: 'role', label: 'Rol', type: 'select', value: u?.role || 'admin', options: [{ value: 'admin', label: 'Administrador (puede modificar todo)' }, { value: 'viewer', label: 'Solo consulta (puede ver reportes y checadas)' }, { value: 'manager', label: 'Jefe de área (ve su departamento y aprueba incidencias)' }] },
        { name: 'department_id', label: 'Departamento (solo para jefe de área)', type: 'select', value: u?.department_id ?? '', options: [{ value: '', label: '— Ninguno —' }, ...state.departments.map((d) => ({ value: d.id, label: `${'— '.repeat(d.depth)}${d.name}` }))] },
        { name: 'password', label: isNew ? 'Contraseña (mínimo 10 caracteres)' : 'Nueva contraseña (déjala vacía para no cambiarla)', type: 'password', required: isNew },
        ...(isNew ? [] : [{ name: 'active', label: 'Usuario activo', type: 'checkbox', value: !!u.active }]),
      ],
      onSubmit: async (v) => { if (isNew) await api('POST', '/api/admin/users', v); else await api('PUT', `/api/admin/users/${u.id}`, v); go('users'); },
    });
  }

  // ---- Bitácora
  VIEWS.audit = async () => {
    const rows = await api('GET', '/api/admin/audit');
    $('main').replaceChildren(h('div', { class: 'toolbar' }, h('h2', null, 'Bitácora de acciones (últimas 300)')),
      table([{ label: 'Fecha', render: (r) => fmtDT(r.created_at) }, { label: 'Usuario', render: (r) => r.username || '—' }, { label: 'Acción', key: 'action' },
        { label: 'Entidad', render: (r) => `${r.entity}${r.entity_id ? ' #' + r.entity_id : ''}` }, { label: 'Detalle', render: (r) => h('code', { style: 'font-size:.78rem;word-break:break-all' }, r.detail || '') }], rows));
  };

  $('dlg').addEventListener('close', () => { $('dlg').style.width = ''; });

  // API interna para los módulos (admin-org.js, admin-hr.js, admin-reports.js)
  const deptOptions = (blank = '— Todos —') => [{ value: '', label: blank }, ...state.departments.map((d) => ({ value: d.id, label: `${'— '.repeat(d.depth)}${d.name}` }))];
  const empOptions = (onlyActive = true) => state.employees.filter((e) => !onlyActive || e.active).map((e) => ({ value: e.id, label: `${e.employee_code} · ${e.full_name}` }));
  const selectEl = (opts, value) => h('select', null, opts.map((o) => h('option', { value: o.value, selected: String(o.value) === String(value ?? '') }, o.label)));
  window.CC = {
    $, h, api, state, canWrite, isAdmin, isManager, fmtDT, hrs, DAYS, DAY_S, TYPE_LABEL, todayLocal, addDaysStr, toast,
    formDialog, infoDialog, table, badge, go, loadLists, VIEWS, deptOptions, empOptions, selectEl,
    start: () => boot(),
  };
})();
