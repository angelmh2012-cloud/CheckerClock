'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const steps = ['step-curp', 'step-action', 'step-photo', 'step-done', 'step-mine', 'step-records'];
  let tz = 'America/Mexico_City';
  let offsetMs = 0; // diferencia servidor - dispositivo, para mostrar la hora del servidor
  let session = null; // { challenge, photoRequired, employee }
  let stream = null;
  let photoData = null;
  let pendingType = null;
  let doneTimer = null;
  let correctionDays = 15;
  let workerToken = null;

  // Activación del punto de checado: /?r=TOKEN se guarda en este dispositivo y se quita de la barra de direcciones
  let clockToken = '';
  try {
    const u = new URL(location.href);
    const t = u.searchParams.get('r');
    if (t) { localStorage.setItem('cc_clock_token', t); u.searchParams.delete('r'); history.replaceState(null, '', u.pathname + u.search); }
    clockToken = localStorage.getItem('cc_clock_token') || '';
  } catch (e) { /* almacenamiento no disponible: el dispositivo queda sin registrar */ }
  let clockAuthorized = true;

  function show(id) {
    steps.forEach((s) => $(s).classList.toggle('hidden', s !== id));
    if (id === 'step-curp') { $('curp').value = ''; $('curp').focus(); $('mine-link').classList.toggle('hidden', !clockAuthorized); }
  }

  async function api(url, body) {
    const headers = body ? { 'Content-Type': 'application/json' } : {};
    if (clockToken) headers['X-Clock-Token'] = clockToken;
    const r = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Error de comunicación con el servidor');
    return data;
  }

  // ---- Reloj (hora del servidor) ----
  function tick() {
    const now = new Date(Date.now() + offsetMs);
    $('clock').textContent = new Intl.DateTimeFormat('es-MX', {
      timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(now);
    $('date').textContent = new Intl.DateTimeFormat('es-MX', {
      timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    }).format(now);
  }
  async function syncClock() {
    try {
      const t0 = Date.now();
      const c = await api('/api/kiosk/clock');
      const t1 = Date.now();
      offsetMs = new Date(c.now).getTime() - (t0 + t1) / 2;
      tz = c.tz;
      $('company').textContent = c.company;
      clockAuthorized = c.authorized !== false;
      $('clock-name').textContent = c.clock ? `${c.clock.name}${c.clock.location ? ' · ' + c.clock.location : ''}` : '';
      $('unauth').classList.toggle('hidden', clockAuthorized);
      $('curp-btn').disabled = !clockAuthorized;
      if (!clockAuthorized) { clockToken && localStorage.removeItem('cc_clock_token'); }
      correctionDays = c.correctionDays || 15;
      document.title = `${c.company} · Reloj checador`;
      $('photo-notice').textContent =
        `Tu foto se usa únicamente para verificar tu identidad y se conserva ${c.photoRetentionDays} días.`;
    } catch (e) { /* el reloj local sigue funcionando */ }
  }
  setInterval(tick, 500); tick();
  syncClock(); setInterval(syncClock, 5 * 60 * 1000);

  // ---- Paso 1: CURP ----
  $('curp').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  $('curp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('curp-error').textContent = '';
    $('curp-btn').disabled = true;
    try {
      session = await api('/api/kiosk/lookup', { curp: $('curp').value });
      renderActions();
      show('step-action');
    } catch (err) {
      $('curp-error').textContent = err.message;
    } finally { $('curp-btn').disabled = false; }
  });

  // ---- Paso 2: acciones ----
  const LAST_TXT = {
    ENTRADA: 'Última checada: entrada', SALIDA_COMIDA: 'Última checada: salida a comer',
    REGRESO_COMIDA: 'Última checada: regreso de comer', SALIDA: 'Última checada: salida',
  };
  function renderActions() {
    $('hello').textContent = `Hola, ${session.employee.name}`;
    $('last-info').textContent = session.last
      ? `${LAST_TXT[session.last.type]} · ${new Intl.DateTimeFormat('es-MX', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(new Date(session.last.at))}`
      : 'Aún no tienes checadas registradas.';
    $('stale-info').textContent = session.stale
      ? 'Tu última entrada quedó sin salida. Se registrará una nueva entrada y se avisará a administración.' : '';
    $('action-error').textContent = '';
    const box = $('actions');
    box.replaceChildren();
    session.allowed.forEach((a, i) => {
      const b = document.createElement('button');
      b.textContent = a.label;
      if (i === session.allowed.length - 1 || a.type === 'ENTRADA') b.classList.add('primary');
      b.addEventListener('click', () => choose(a.type));
      box.appendChild(b);
    });
  }
  $('cancel-action').addEventListener('click', () => { session = null; show('step-curp'); });

  async function choose(type) {
    pendingType = type;
    if (session.photoRequired) { await startCamera(); show('step-photo'); return; }
    await submit();
  }

  // ---- Paso 3: foto ----
  async function startCamera() {
    photoData = null;
    $('shot').classList.add('hidden'); $('video').classList.remove('hidden');
    $('snap').classList.remove('hidden'); $('retake').classList.add('hidden'); $('send-photo').classList.add('hidden');
    $('photo-error').textContent = '';
    $('file-fallback-label').classList.add('hidden');
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('sin cámara');
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      $('video').srcObject = stream;
    } catch (e) {
      // Sin HTTPS o sin permiso: se usa la cámara nativa del dispositivo mediante <input capture>
      $('snap').classList.add('hidden');
      $('file-fallback-label').classList.remove('hidden');
    }
  }
  function stopCamera() {
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    $('video').srcObject = null;
  }
  function frameToJpeg(source, w, h) {
    const max = 640;
    const scale = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * scale); c.height = Math.round(h * scale);
    c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.72);
  }
  function showShot(dataUrl) {
    photoData = dataUrl;
    $('shot').src = dataUrl;
    $('shot').classList.remove('hidden'); $('video').classList.add('hidden');
    $('snap').classList.add('hidden'); $('retake').classList.remove('hidden'); $('send-photo').classList.remove('hidden');
  }
  $('snap').addEventListener('click', () => {
    const v = $('video');
    if (!v.videoWidth) { $('photo-error').textContent = 'La cámara aún no está lista.'; return; }
    showShot(frameToJpeg(v, v.videoWidth, v.videoHeight));
    stopCamera();
  });
  $('file-fallback').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const img = new Image();
    img.onload = () => { showShot(frameToJpeg(img, img.naturalWidth, img.naturalHeight)); URL.revokeObjectURL(img.src); };
    img.onerror = () => { $('photo-error').textContent = 'No se pudo leer la imagen.'; };
    img.src = URL.createObjectURL(f);
    e.target.value = '';
  });
  $('retake').addEventListener('click', startCamera);
  $('send-photo').addEventListener('click', submit);
  $('cancel-photo').addEventListener('click', () => { stopCamera(); session = null; show('step-curp'); });

  // ---- Enviar checada ----
  async function submit() {
    const errBox = session.photoRequired ? $('photo-error') : $('action-error');
    errBox.textContent = '';
    try {
      const r = await api('/api/kiosk/punch', { challenge: session.challenge, type: pendingType, photo: photoData || undefined });
      stopCamera();
      $('done-title').textContent = `${r.label.replace('Registrar ', '').replace('Salir a ', 'Salida a ').replace('Regresar de ', 'Regreso de ')} registrada`;
      $('done-name').textContent = r.name;
      $('done-time').textContent = new Intl.DateTimeFormat('es-MX', { timeZone: tz, dateStyle: 'full', timeStyle: 'medium' }).format(new Date(r.at));
      session = null; photoData = null;
      show('step-done');
      clearTimeout(doneTimer);
      doneTimer = setTimeout(reset, 6000);
    } catch (err) {
      errBox.textContent = err.message;
      if (/expiró/.test(err.message)) setTimeout(reset, 2500);
    }
  }
  function reset() { workerToken = null; clearTimeout(doneTimer); stopCamera(); session = null; photoData = null; show('step-curp'); }
  $('done-btn').addEventListener('click', reset);

  // ---- Consulta de mis registros y solicitud de corrección (LFT art. 132 fr. XXXIV) ----
  const fmt = (iso) => new Intl.DateTimeFormat('es-MX', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  $('mine-link').addEventListener('click', () => { $('mine-error').textContent = ''; $('mine-pin').value = ''; $('mine-curp').value = ''; show('step-mine'); $('mine-curp').focus(); });
  $('mine-cancel').addEventListener('click', reset);
  $('mine-curp').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  $('mine-pin').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
  $('mine-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('mine-error').textContent = '';
    try {
      const r = await api('/api/kiosk/my-records', { curp: $('mine-curp').value, pin: $('mine-pin').value });
      workerToken = r.token;
      $('rec-hello').textContent = `${r.employee.name} · últimos 30 días`;
      const box = $('rec-list'); box.replaceChildren();
      if (!r.punches.length) box.textContent = 'No hay checadas en los últimos 30 días.';
      r.punches.forEach((p) => {
        const row = document.createElement('div');
        row.className = 'rec-row' + (p.voided ? ' rec-void' : '');
        row.textContent = `${fmt(p.at)} · ${p.label}${p.source === 'MANUAL' ? ' (captura manual)' : ''}${p.voided ? ` — anulada: ${p.voidedReason || ''}` : ''}`;
        box.appendChild(row);
      });
      $('corr-days').textContent = r.correctionDays || correctionDays;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
      $('corr-date').value = today; $('corr-date').max = today;
      $('corr-desc').value = ''; $('corr-error').textContent = ''; $('corr-ok').textContent = '';
      show('step-records');
    } catch (err) { $('mine-error').textContent = err.message; $('mine-pin').value = ''; }
  });
  $('corr-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('corr-error').textContent = ''; $('corr-ok').textContent = '';
    try {
      await api('/api/kiosk/correction', { token: workerToken, work_date: $('corr-date').value, description: $('corr-desc').value });
      $('corr-ok').textContent = 'Solicitud enviada. Administración la atenderá y no necesitas hacer nada más.';
      $('corr-desc').value = '';
    } catch (err) { $('corr-error').textContent = err.message; }
  });
  $('rec-close').addEventListener('click', () => { workerToken = null; reset(); });

  // Inactividad: regresar a la captura de CURP
  let idle;
  function bump() {
    clearTimeout(idle);
    idle = setTimeout(() => { if (!$('step-curp').classList.contains('hidden')) return; reset(); }, 90 * 1000);
  }
  ['click', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, bump));
  bump();
  show('step-curp');
})();
