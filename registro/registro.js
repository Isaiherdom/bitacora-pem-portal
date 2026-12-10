// Bitácora PEM · registro de jornada desde el navegador (computadora o iPhone).
// Mismo registro que la app: cada evento lo firma una llave ECDSA P-256 que vive en este
// navegador y no se puede copiar (WebCrypto, no exportable), se encadena con el anterior
// (SHA-256) y se envía al servidor, que verifica firma, cadena y hora.
'use strict';

const API = 'https://anfsktczoycjpalgwgec.supabase.co/functions/v1';
const VERSION = 'web-1.2';
const TZ = 'America/Mexico_City';

// Mismos textos y versiones que la app (sus huellas deben coincidir).
const NOTICE_V = 'piloto-0.1';
const NOTICE = 'Aviso de privacidad (versión piloto). Bitácora PEM registra el inicio, los descansos y el fin de tu jornada, '
  + 'tu ubicación solo en el momento de cada registro y las fotos o notas que tú decidas tomar. '
  + 'No te sigue por GPS durante el día, no usa reconocimiento facial y no lee tus mensajes ni contactos. '
  + 'Puedes consultar tus registros y ejercer tus derechos ARCO con Recursos Humanos.';
const AGREE_V = 'piloto-0.1';
const AGREE = 'Acuerdo de registro electrónico de jornada (versión piloto). PEM y la persona trabajadora acuerdan usar '
  + 'Bitácora PEM como registro electrónico de la jornada, conforme al artículo 132, fracción XXXIV, de la Ley Federal del Trabajo. '
  + 'La persona trabajadora puede consultar sus registros en todo momento.';

const STATUS = {
  EN_TURNO: 'En turno', DESCANSO_EN_SITIO: 'Descanso en sitio', DESCANSO_FUERA: 'Descanso fuera de sitio',
  TRASLADO: 'Traslado', CAPACITACION: 'Capacitación', GUARDIA_DISPONIBLE: 'Guardia disponible',
  LLAMADO_EXTRAORDINARIO: 'Llamado extraordinario', EMERGENCIA_OPERATIVA: 'Emergencia operativa', FUERA: 'Fuera de jornada',
};
const WORKING = new Set(['EN_TURNO', 'CAPACITACION', 'LLAMADO_EXTRAORDINARIO', 'EMERGENCIA_OPERATIVA']);
const RESTING = new Set(['DESCANSO_EN_SITIO', 'DESCANSO_FUERA']);
const LOC_WHY = { permiso_denegado: 'el navegador no tiene permiso de ubicación', sin_senal: 'no se pudo obtener la ubicación', error: 'el navegador no permite ubicación' };

const $ = (id) => document.getElementById(id);
const BOOT = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
let S = null;           // estado guardado (IndexedDB)
let KEYS = null;        // par de llaves (no exportable)
let syncing = false;
let lastSyncError = null;
let locationIssue = null;

// ---------------- utilidades ----------------
const enc = new TextEncoder();
const b64 = (bytes) => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s); };
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (text) => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// JSON canónico (RFC 8785), idéntico al del servidor.
function canonicalize(v) {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean': return v ? 'true' : 'false';
    case 'number': if (!Number.isFinite(v)) throw new Error('número no finito'); return JSON.stringify(v);
    case 'string': return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return '[' + v.map(canonicalize).join(',') + ']';
      const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(v[k])).join(',') + '}';
    }
    default: throw new Error('tipo no soportado');
  }
}

async function sign(text) {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, KEYS.privateKey, enc.encode(text));
  return b64(sig);
}

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3500);
}
const fmtTime = (iso) => new Date(iso).toLocaleTimeString('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const localDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const hm = (min) => `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, '0')}`;

// ---------------- almacenamiento (IndexedDB) ----------------
function db() {
  return db.p || (db.p = new Promise((res, rej) => {
    const r = indexedDB.open('bitacora-pem', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function kv(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('kv', mode); const st = tx.objectStore('kv'); const req = fn(st);
    tx.oncomplete = () => res(req && req.result); tx.onerror = () => rej(tx.error);
  });
}
const kvGet = (k) => kv('readonly', (s) => s.get(k));
const kvSet = (k, v) => kv('readwrite', (s) => s.put(v, k));
const save = () => kvSet('state', S);

// Un solo registro a la vez, aunque haya varias pestañas abiertas (protege la cadena).
const withLock = (fn) => (navigator.locks ? navigator.locks.request('bitacora-pem-chain', fn) : fn());

// ---------------- servidor ----------------
async function post(fn, body) {
  let r;
  try {
    r = await fetch(`${API}/${fn}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch { throw { offline: true }; }
  let data = {};
  try { data = await r.json(); } catch { /* sin cuerpo */ }
  if (!r.ok) throw { status: r.status, code: data.error || `http_${r.status}` };
  return data;
}

async function pull() {
  const request = { device_id: S.device_id, requested_at: new Date().toISOString(), app_version: VERSION };
  const before = performance.now();
  const r = await post('sync-pull', { request, signature: await sign(canonicalize(request)) });
  const after = performance.now();
  S.anchor = { server_at: r.server_time, monotonic_ms: Math.round((before + after) / 2), boot_id: BOOT };
  if (r.data) S.reference = r.data;
  delete S.revoked;
  await save();
}

async function verifyReceipt(receipt) {
  try {
    const key = await crypto.subtle.importKey('jwk', S.receipt_jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromB64(receipt.signature), enc.encode(receipt.payload));
  } catch { return false; }
}

async function sync() {
  if (!S || !S.device_id || syncing) return;
  syncing = true; lastSyncError = null; renderSync();
  let recovered = false;
  try {
    await withLock(async () => {
      S = (await kvGet('state')) || S;
      await pull();
      for (;;) {
        const unsent = S.outbox.filter((e) => !e.sent).slice(0, 100);
        if (!unsent.length) break;
        const r = await post('sync-push', { device_id: S.device_id, events: unsent.map((e) => ({ canonical: e.canonical, hash: e.hash, signature: e.signature })) });
        const accepted = new Set(r.accepted_hashes || []);
        const results = r.results || [];
        const dup = new Set(results.filter((x) => x.status === 'duplicate').map((x) => x.seq));
        for (const e of S.outbox) if (accepted.has(e.hash) || dup.has(e.seq)) e.sent = true;
        S.last_receipt = { at: new Date().toISOString(), valid: await verifyReceipt(r.receipt), last_seq: r.last_seq };
        await save();
        if (r.stop === 'gap' && !recovered) {
          const gap = results.find((x) => x.code === 'gap');
          const expected = gap && gap.expected;
          if (expected && S.outbox.some((e) => e.seq === expected)) {
            for (const e of S.outbox) if (e.seq >= expected) e.sent = false;
            recovered = true; await save(); continue;
          }
          lastSyncError = 'El servidor necesita registros que este navegador ya no conserva.'; break;
        }
        if (r.stop || (!accepted.size && !dup.size)) { lastSyncError = `El servidor detuvo el envío (${r.stop || 'sin aceptados'}).`; break; }
      }
      // Conserva lo pendiente y lo enviado de los últimos 35 días.
      const limit = Date.now() - 35 * 86400000;
      S.outbox = S.outbox.filter((e) => !e.sent || new Date(e.at).getTime() > limit);
      S.last_sync = new Date().toISOString();
      await save();
    });
  } catch (e) {
    if (e && e.offline) lastSyncError = 'Sin conexión. Los registros quedan guardados aquí y se envían al volver la conexión.';
    else if (e && (e.code === 'device_revoked' || e.code === 'device_blocked')) { S.revoked = e.code; await save(); }
    else lastSyncError = `El servidor respondió: ${(e && e.code) || e}`;
  } finally {
    syncing = false; route();
  }
}

// ---------------- ubicación ----------------
let lastFix = null, lastFixAt = 0;
function getLocation() {
  if (lastFix && Date.now() - lastFixAt < 60000) return Promise.resolve({ ...lastFix });
  return new Promise((res) => {
    const miss = (why) => { locationIssue = why; res({ unavailable: why }); };
    if (!navigator.geolocation) return miss('error');
    navigator.geolocation.getCurrentPosition((p) => {
      const r6 = (v) => Math.round(v * 1e6) / 1e6;
      lastFix = { lat: r6(p.coords.latitude), lon: r6(p.coords.longitude), accuracy_m: Math.round(p.coords.accuracy), source: 'navegador' };
      lastFixAt = Date.now(); locationIssue = null; res({ ...lastFix });
    }, (err) => miss(err.code === 1 ? 'permiso_denegado' : 'sin_senal'),
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}

// ---------------- eventos ----------------
async function record(type, payload, opts = {}) {
  const loc = await getLocation();
  let id;
  await withLock(async () => {
    S = (await kvGet('state')) || S; // otra pestaña pudo avanzar la cadena
    const seq = S.seq + 1;
    id = crypto.randomUUID();
    const at = new Date().toISOString();
    const env = {
      id, tenant_id: S.tenant_id, device_id: S.device_id, seq, prev_hash: S.prev_hash, type, type_version: 1,
      worker_id: S.worker_id, actor_id: S.worker_id, device_clock_at: at, gnss_at: null,
      monotonic_ms: Math.round(performance.now()), boot_id: BOOT, anchor: S.anchor, location: loc,
      payload, attachments: [], corrects: opts.corrects || null,
    };
    const canonical = canonicalize(env);
    const hash = await sha256Hex(canonical);
    const signature = await sign(canonical);
    S.outbox.push({ id, seq, canonical, hash, signature, type, payload, at, loc: loc.lat != null, sent: false });
    S.seq = seq; S.prev_hash = hash;
    if (opts.newStatus) { S.status = opts.newStatus; S.status_at = at; }
    await save(); // primero queda guardado y firmado aquí
  });
  return id;
}

// ---------------- horas de hoy (con los registros de este equipo) ----------------
function changes() {
  const accepted = new Set(S.outbox.filter((e) => e.type === 'fp.jornada.ack' && e.payload.response === 'accept').map((e) => e.payload.target_event_id));
  const corr = S.outbox.filter((e) => e.type === 'fp.admin.correction' && accepted.has(e.id)).map((e) => e.payload);
  const replaced = new Set(corr.map((c) => c.target_event_id).filter(Boolean));
  const out = S.outbox.filter((e) => e.type === 'fp.jornada.status' && !replaced.has(e.id))
    .map((e) => ({ at: new Date(e.at), status: e.payload.reason === 'fin_de_jornada' ? 'FUERA' : e.payload.status }));
  for (const c of corr) if (c.action !== 'void' && c.replacement && c.replacement.occurred_at) out.push({ at: new Date(c.replacement.occurred_at), status: c.replacement.status });
  return out.sort((a, b) => a.at - b.at);
}
function today() {
  const list = changes(); const day = localDate(new Date()); const now = new Date();
  let work = 0, rest = 0, travel = 0;
  list.forEach((c, i) => {
    const end = i + 1 < list.length ? list[i + 1].at : now;
    if (c.status === 'FUERA' || localDate(c.at) !== day && localDate(end) !== day) return;
    const start = localDate(c.at) === day ? c.at : new Date(`${day}T00:00:00-06:00`);
    const m = Math.max(0, (end - start) / 60000);
    if (WORKING.has(c.status)) work += m; else if (RESTING.has(c.status)) rest += m; else if (c.status === 'TRASLADO') travel += m;
  });
  return { work, rest, travel };
}
// Jornada abierta completa: desde la primera situación después del último fin de jornada.
// Un turno nocturno se cierra entero y se fecha el día en que empezó.
function shift() {
  const list = changes(); const now = new Date();
  let from = -1;
  list.forEach((c, i) => { if (c.status === 'FUERA') from = -1; else if (from < 0) from = i; });
  if (from < 0) return null;
  let work = 0, rest = 0, travel = 0;
  for (let i = from; i < list.length; i++) {
    const c = list[i]; const end = i + 1 < list.length ? list[i + 1].at : now;
    const m = Math.max(0, (end - c.at) / 60000);
    if (WORKING.has(c.status)) work += m; else if (RESTING.has(c.status)) rest += m; else if (c.status === 'TRASLADO') travel += m;
  }
  return { start: list[from].at, work, rest, travel };
}
function current() {
  const w = ((S.reference && S.reference.workers) || []).find((x) => x.id === S.worker_id) || {};
  const localAt = S.status_at ? new Date(S.status_at) : null;
  const remoteAt = w.last_status_at ? new Date(w.last_status_at) : null;
  if (remoteAt && w.last_status && (!localAt || remoteAt > localAt)) return { status: w.last_status, at: w.last_status_at };
  return { status: S.status || null, at: S.status_at || null };
}
const unreadReviews = () => ((S.reference && S.reference.dispute_reviews) || [])
  .filter((r) => r.worker_id === S.worker_id && !(S.seen_reviews || []).includes(r.ack_event_id));
const pendingCorrections = () => ((S.reference && S.reference.corrections) || [])
  .filter((c) => c.worker_id === S.worker_id && !(S.answered || []).includes(c.id));

// ---------------- pantallas ----------------
const VIEWS = ['v-loading', 'v-unsupported', 'v-enroll', 'v-pin', 'v-consent', 'v-revoked', 'v-home', 'v-close', 'v-corr'];
function show(id) { for (const v of VIEWS) $(v).classList.toggle('hidden', v !== id); }
let screen = null; // 'close' o 'corr' cuando el usuario abre esas pantallas

function route() {
  if (!S || !S.device_id) return show('v-enroll');
  if (sessionStorage.getItem('unlocked') !== S.device_id) return show('v-pin');
  if (S.revoked) {
    const pend = S.outbox.filter((e) => !e.sent).length;
    $('r-pending').textContent = pend ? `Quedan ${pend} registros sin enviar: avisa a RH antes de borrar nada.` : 'Todos los registros de este navegador ya están en el servidor.';
    $('b-reset').classList.toggle('hidden', pend > 0);
    return show('v-revoked');
  }
  if (!S.consented) return show('v-consent');
  if (screen === 'close') return show('v-close');
  if (screen === 'corr') { renderCorrections(); return show('v-corr'); }
  renderHome(); show('v-home');
}

function renderSync() {
  if (!$('sync')) return;
  const pend = S ? S.outbox.filter((e) => !e.sent).length : 0;
  $('sync').textContent = syncing ? 'Enviando…'
    : lastSyncError ? lastSyncError
    : pend ? `${pend} registro(s) por enviar`
    : S && S.last_sync ? `Todo enviado · ${fmtTime(S.last_sync)} · ${VERSION}` : '';
}

function renderHome() {
  const names = (S.reference && S.reference.workers) || [];
  const me = names.find((w) => w.id === S.worker_id);
  if (me && me.full_name) $('hello').textContent = `Hola, ${me.full_name.split(' ')[0]}`;
  $('sub').textContent = new Date().toLocaleDateString('es-MX', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
  const cur = current(); const st = cur.status;
  $('h-status').textContent = st ? (STATUS[st] || st) : 'Sin registro hoy';
  $('h-since').textContent = cur.at && st && st !== 'FUERA' ? `Desde las ${fmtTime(cur.at)}` : '';
  const t = today(); $('k-work').textContent = hm(t.work); $('k-rest').textContent = hm(t.rest);
  const inDay = st && st !== 'FUERA';
  $('b-main').textContent = !inDay ? 'Iniciar jornada' : st === 'EN_TURNO' ? 'Tomar descanso' : 'Regresar al turno';
  $('b-main').dataset.to = !inDay ? 'EN_TURNO' : st === 'EN_TURNO' ? 'DESCANSO_EN_SITIO' : 'EN_TURNO';
  $('b-end').classList.toggle('hidden', !inDay);
  const day = localDate(new Date());
  const items = S.outbox.filter((e) => localDate(new Date(e.at)) === day && (e.type === 'fp.jornada.status' || e.type === 'fp.jornada.close'));
  $('today').innerHTML = items.length ? items.map((e) => `<li><span>${e.type === 'fp.jornada.close' ? 'Cierre de jornada firmado' : e.payload.reason === 'fin_de_jornada' ? 'Fin de jornada' : (STATUS[e.payload.status] || e.payload.status)}${e.loc ? '' : ' · sin ubicación'}</span><span class="t">${fmtTime(e.at)}${e.sent ? ' · <b class="okmark">Recibido ✓</b>' : ' · <b class="pendmark">Por enviar</b>'}</span></li>`).join('')
    : '<li><span class="muted">Sin registros en este navegador hoy.</span></li>';
  const n = pendingCorrections().length;
  $('corr-banner').textContent = n === 1 ? 'RH propone 1 corrección a tus registros. Revísala.' : `RH propone ${n} correcciones a tus registros. Revísalas.`;
  $('corr-banner').classList.toggle('hidden', !n);
  const revs = unreadReviews();
  $('rev-banner').textContent = revs.length === 1 ? 'RH respondió a tu inconformidad. Toca para leerla.' : `RH respondió ${revs.length} inconformidades. Toca para leerlas.`;
  $('rev-banner').classList.toggle('hidden', !revs.length);
  $('loc-banner').textContent = locationIssue ? `Tu último registro se guardó sin ubicación: ${LOC_WHY[locationIssue] || locationIssue}. Permite la ubicación para este sitio en el navegador.` : '';
  $('loc-banner').classList.toggle('hidden', !locationIssue);
  renderSync();
}

function renderCorrections() {
  const fmt = (iso) => iso ? new Date(iso).toLocaleString('es-MX', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const what = (c) => c.action === 'void' ? `Anular «${STATUS[c.target_status] || c.target_status}» del ${fmt(c.target_occurred_at)}`
    : c.action === 'replace' ? `Cambiar «${STATUS[c.target_status] || c.target_status}» del ${fmt(c.target_occurred_at)} por «${STATUS[c.new_status] || c.new_status}» el ${fmt(c.new_occurred_at)}`
    : `Agregar «${STATUS[c.new_status] || c.new_status}» el ${fmt(c.new_occurred_at)}`;
  const list = pendingCorrections();
  $('corr-list').innerHTML = list.length ? list.map((c) => `<div class="card corr"><h3>${what(c)}</h3><p>Motivo: ${escapeHtml(c.reason)}</p>
    <p class="muted">Propone: ${escapeHtml(c.requested_by || 'RH')}</p>
    <div class="row"><button class="btn" data-no="${c.id}">No estoy de acuerdo</button><button class="btn primary" data-yes="${c.id}">Acepto</button></div></div>`).join('')
    : '<div class="card"><p class="muted">No tienes correcciones pendientes.</p></div>';
  $('corr-list').querySelectorAll('button').forEach((b) => b.onclick = () => answer(list.find((c) => c.id === (b.dataset.yes || b.dataset.no)), !!b.dataset.yes));
}
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function answer(c, accept) {
  let comment = '';
  if (!accept) {
    comment = (prompt('¿Por qué no estás de acuerdo? (obligatorio)') || '').trim();
    if (comment.length < 3) return;
  } else if (!confirm('Tu aceptación queda firmada. El registro original no se borra. ¿Aceptas la corrección?')) return;
  const corrId = await record('fp.admin.correction', {
    proposal_id: c.id, target_event_id: c.target_event_id, action: c.action, reason: c.reason, requested_by: c.requested_by,
    replacement: c.action === 'void' ? null : { status: c.new_status, occurred_at: c.new_occurred_at },
  }, { corrects: c.target_event_id });
  await record('fp.jornada.ack', { target_event_id: corrId, response: accept ? 'accept' : 'dispute', ...(comment ? { comment } : {}) });
  S.answered = [...(S.answered || []), c.id]; await save();
  toast(accept ? 'Corrección aceptada' : 'Quedó registrado tu desacuerdo');
  if (!pendingCorrections().length) screen = null;
  route(); sync();
}

// ---------------- acciones ----------------
async function busy(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (e) { toast(e && e.code ? `Error: ${e.code}` : String(e && e.message || e)); }
  finally { btn.disabled = false; }
}

$('b-main').onclick = () => busy($('b-main'), async () => {
  const to = $('b-main').dataset.to;
  await record('fp.jornada.status', { status: to }, { newStatus: to });
  toast(to === 'EN_TURNO' ? 'Registrado: en turno' : 'Registrado: descanso');
  route(); sync();
});
$('b-other').onclick = () => busy($('b-other'), async () => {
  const to = $('s-other').value; if (!to) return;
  await record('fp.jornada.status', { status: to }, { newStatus: to });
  $('s-other').value = ''; toast(`Registrado: ${STATUS[to]}`); route(); sync();
});
$('b-end').onclick = () => {
  const t = shift() || { ...today(), start: new Date() };
  $('x-work').textContent = hm(t.work); $('x-rest').textContent = hm(t.rest);
  const crosses = localDate(t.start) !== localDate(new Date());
  $('x-when').textContent = crosses
    ? `Desde el ${t.start.toLocaleString('es-MX', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} (tu jornada cruzó la medianoche y se cierra completa), llevas`
    : 'Hoy llevas';
  $('x-dispute').checked = false; $('x-why').classList.add('hidden'); $('x-comment').value = ''; $('x-err').textContent = '';
  screen = 'close'; route();
};
$('x-dispute').onchange = () => $('x-why').classList.toggle('hidden', !$('x-dispute').checked);
$('b-close-cancel').onclick = () => { screen = null; route(); };
$('b-close-ok').onclick = () => busy($('b-close-ok'), async () => {
  const dispute = $('x-dispute').checked; const comment = $('x-comment').value.trim();
  if (dispute && comment.length < 3) { $('x-err').textContent = 'Escribe por qué no estás de acuerdo.'; return; }
  const t = shift() || { ...today(), start: new Date() };
  await record('fp.jornada.status', { status: 'DESCANSO_FUERA', reason: 'fin_de_jornada' }, { newStatus: 'FUERA' });
  const closeId = await record('fp.jornada.close', {
    work_date: localDate(t.start), role: 'worker',
    summary: { work_minutes: Math.round(t.work), rest_minutes: Math.round(t.rest), travel_minutes: Math.round(t.travel), app_version: VERSION },
  });
  if (dispute) await record('fp.jornada.ack', { target_event_id: closeId, response: 'dispute', comment });
  screen = null; toast('Jornada terminada'); route(); sync();
});
$('corr-banner').onclick = () => { screen = 'corr'; route(); };

// «Mis registros»: el servidor arma el PDF firmado con los últimos 90 días.
$('b-records').onclick = () => busy($('b-records'), async () => {
  const request = { device_id: S.device_id, worker_id: S.worker_id, days: 90, requested_at: new Date().toISOString() };
  const body = JSON.stringify({ request, signature: await sign(canonicalize(request)) });
  let r;
  try { r = await fetch(`${API}/worker-records`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); }
  catch { throw { code: 'sin conexión' }; }
  if (!r.ok) { let d = {}; try { d = await r.json(); } catch { /* */ } throw { code: d.error || `http_${r.status}` }; }
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a'); a.href = url; a.download = 'Mis registros.pdf';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast('Descargado: Mis registros.pdf');
});
$('b-report').onclick = () => busy($('b-report'), async () => {
  const message = (prompt('Cuéntanos qué pasó. Se envía a RH con los datos técnicos de este navegador.') || '').trim();
  if (message.length < 3) return;
  const request = {
    device_id: S.device_id, worker_id: S.worker_id, message: message.slice(0, 2000), requested_at: new Date().toISOString(),
    diagnostics: { app_version: VERSION, browser: navigator.userAgent.slice(0, 200), seq: S.seq, pending: S.outbox.filter((e) => !e.sent).length,
      last_error: lastSyncError ? String(lastSyncError).slice(0, 300) : null, location_issue: locationIssue || null },
  };
  try { await post('report-problem', { request, signature: await sign(canonicalize(request)) }); }
  catch (e) { throw e && e.offline ? { code: 'sin conexión, intenta más tarde' } : e; }
  toast('Reporte enviado a RH ✓');
});
$('rev-banner').onclick = async () => {
  const r = unreadReviews()[0]; if (!r) return;
  alert(`Respuesta de RH\n\n${r.note}\n\n${r.reviewed_by || 'RH'}${r.comment ? `\n\nTú dijiste: «${r.comment}»` : ''}${r.status === 'corrected' ? '\n\nRH también te envió una corrección para que la revises.' : ''}`);
  S.seen_reviews = [...(S.seen_reviews || []), r.ack_event_id]; await save(); route();
};
$('b-corr-back').onclick = () => { screen = null; route(); };

// Alta
$('f-enroll').addEventListener('submit', (ev) => {
  ev.preventDefault();
  busy(ev.submitter || $('f-enroll').querySelector('button'), async () => {
    $('e-err').textContent = '';
    const code = $('e-code').value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    const pin = $('e-pin').value;
    if (!/^[A-Z0-9]{10}$/.test(code)) { $('e-err').textContent = 'El código tiene 10 letras o números.'; return; }
    if (!/^\d{6}$/.test(pin)) { $('e-err').textContent = 'El PIN debe tener 6 dígitos.'; return; }
    if (pin !== $('e-pin2').value) { $('e-err').textContent = 'Los PIN no coinciden.'; return; }
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const spki = b64(await crypto.subtle.exportKey('spki', keys.publicKey));
    let r;
    try {
      r = await post('device-enroll', { code, public_key_spki_b64: spki, platform: 'web', model: describeDevice(), app_version: VERSION });
    } catch (e) {
      $('e-err').textContent = e.offline ? 'Sin conexión. Intenta de nuevo.'
        : e.code === 'invalid_code' ? 'Código inválido, ya usado o vencido. Pide uno nuevo a RH.'
        : e.code === 'code_not_for_web' ? 'Ese código es para una tablet de cuadrilla. Pide a RH un código de equipo personal.'
        : `No se pudo dar de alta (${e.code}).`;
      return;
    }
    await kvSet('keys', keys); KEYS = keys;
    S = {
      device_id: r.device_id, tenant_id: r.tenant_id, worker_id: r.worker_id, mode: r.mode, seq: 0, prev_hash: r.genesis_hash,
      receipt_jwk: r.receipt_public_jwk, outbox: [], anchor: { server_at: r.server_time, monotonic_ms: Math.round(performance.now()), boot_id: BOOT },
      pin: await pinHash(pin), enrolled_at: new Date().toISOString(),
    };
    await save();
    sessionStorage.setItem('unlocked', S.device_id);
    try { await navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch { /* opcional */ }
    await sync();
  });
});
function describeDevice() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : 'Otro';
  const br = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Navegador';
  return `Navegador ${br} · ${os}`;
}

// PIN local (abre el registro en este navegador; no viaja al servidor)
async function pinHash(pin, saltHex) {
  const salt = saltHex ? Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16))) : crypto.getRandomValues(new Uint8Array(16));
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 200000 }, base, 256);
  return { salt: hex(salt), hash: hex(bits) };
}
$('f-pin').addEventListener('submit', (ev) => {
  ev.preventDefault();
  busy(ev.submitter || $('f-pin').querySelector('button'), async () => {
    const until = S.pin_locked_until ? new Date(S.pin_locked_until) : null;
    if (until && until > new Date()) { $('p-err').textContent = `Demasiados intentos. Espera ${Math.ceil((until - new Date()) / 1000)} segundos.`; return; }
    const h = await pinHash($('p-pin').value, S.pin.salt);
    if (h.hash !== S.pin.hash) {
      S.pin_fails = (S.pin_fails || 0) + 1;
      if (S.pin_fails % 5 === 0) S.pin_locked_until = new Date(Date.now() + 30000 * (S.pin_fails / 5)).toISOString();
      await save(); $('p-err').textContent = 'PIN incorrecto.'; $('p-pin').value = ''; return;
    }
    S.pin_fails = 0; S.pin_locked_until = null; await save();
    sessionStorage.setItem('unlocked', S.device_id); $('p-pin').value = ''; $('p-err').textContent = '';
    route(); sync();
  });
});

// Aviso y convenio
$('c-notice').textContent = NOTICE; $('c-agreement').textContent = AGREE;
$('c-ok').onchange = () => { $('b-consent').disabled = !$('c-ok').checked; };
$('b-consent').onclick = () => busy($('b-consent'), async () => {
  await record('fp.admin.consent', { notice_version: NOTICE_V, notice_hash: await sha256Hex(NOTICE) });
  await record('fp.admin.agreement', { template_version: AGREE_V, template_hash: await sha256Hex(AGREE), role: 'worker' });
  S.consented = true; await save(); route(); sync();
});

// Equipo dado de baja
$('b-reset').onclick = async () => {
  if (S.outbox.some((e) => !e.sent)) return;
  if (!confirm('Se borrará el alta de este navegador. Tus registros ya están en el servidor. ¿Continuar?')) return;
  await kvSet('state', null); await kvSet('keys', null); S = null; KEYS = null; sessionStorage.removeItem('unlocked'); route();
};

// ---------------- arranque ----------------
async function start() {
  if (!window.crypto || !crypto.subtle || !window.indexedDB || !crypto.randomUUID) return show('v-unsupported');
  try {
    S = await kvGet('state'); KEYS = await kvGet('keys');
  } catch { return show('v-unsupported'); }
  if (S && !KEYS) S = null; // sin llave no se puede firmar: alta nueva
  route();
  if (S && sessionStorage.getItem('unlocked') === S.device_id) sync();
  // Reintenta el envío al volver la conexión y al regresar a la pestaña.
  addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S && sessionStorage.getItem('unlocked') === S.device_id) sync(); });
  setInterval(() => { if (S && !document.hidden && $('v-home') && !$('v-home').classList.contains('hidden')) renderHome(); }, 30000);
}
start();
