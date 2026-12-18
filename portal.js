// Bitácora PEM · Portal de RH
// Aplicación estática: toda la seguridad vive en Supabase (RLS, permisos por rol y
// verificación en dos pasos obligatoria). Este archivo solo presenta datos.
(() => {
"use strict";
const CFG = window.BITACORA;
const sb = window.supabase.createClient(CFG.url, CFG.key, {
  db: { schema: "api" },
  auth: { persistSession: true, storage: window.sessionStorage },
});

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let TZ = CFG.brand.tz;
const S = { me: null, perms: new Set(), names: {}, workers: [], org: { crews: [], locations: [] }, liveTimer: null, idle: null };

// ---------------- Catálogos ----------------
const STATUS = {
  EN_TURNO: "En turno", DESCANSO_EN_SITIO: "Descanso en sitio", DESCANSO_FUERA: "Descanso fuera de sitio",
  DESCANSO_SEMANAL: "Descanso semanal", TRASLADO: "Traslado", CAPACITACION: "Capacitación",
  GUARDIA_DISPONIBLE: "Guardia disponible", LLAMADO_EXTRAORDINARIO: "Llamado extraordinario",
  EMERGENCIA_OPERATIVA: "Emergencia operativa", FUERA: "Fuera de jornada",
};
const statusColor = (s) => ({ EN_TURNO: "green", CAPACITACION: "green", LLAMADO_EXTRAORDINARIO: "green",
  DESCANSO_EN_SITIO: "terra", DESCANSO_FUERA: "terra", TRASLADO: "olive", GUARDIA_DISPONIBLE: "olive",
  EMERGENCIA_OPERATIVA: "danger" }[s] || "slate");
const statusTex = (s) => ({ green: "textura-verde.jpg", terra: "textura-terracota.jpg" }[statusColor(s)] || "textura-pizarra.jpg");
const CONF = { A: "Hora verificada con el servidor", B: "Hora por reloj interno del equipo", C: "Hora del teléfono (sin verificar)" };
const TYPES = {
  "fp.jornada.status": "Cambio de situación", "fp.jornada.close": "Cierre de jornada", "fp.location.late": "Ubicación complementaria",
  "fp.jornada.ack": "Respuesta del trabajador", "fp.ops.note": "Nota", "fp.admin.consent": "Aviso aceptado",
  "fp.admin.agreement": "Acuerdo de registro electrónico", "fp.emergency.declare": "Emergencia declarada",
  "fp.emergency.close": "Emergencia cerrada", "fp.ops.handover": "Entrega de turno", "fp.safety.observation": "Observación de seguridad",
  "fp.admin.correction": "Corrección propuesta por RH",
};
const LOC_WHY = { gps_apagado: "GPS apagado en el teléfono", permiso_denegado: "La app no tiene permiso de ubicación",
  sin_senal: "Sin señal de GPS al registrar", error: "Error del teléfono al leer la ubicación", sin_dato: "Versión anterior de la app (sin motivo)" };
const CORR_ACTION = { void: "Anular", replace: "Cambiar", add: "Agregar olvidado" };
const CORR_STATE = { pending: ["Pendiente", "B"], accepted: ["Aceptada", "A"], rejected: ["Rechazada", "C"], cancelled: ["Cancelada", ""] };

// ---------------- Formatos ----------------
const fmt = (d, o) => d ? new Intl.DateTimeFormat("es-MX", { timeZone: TZ, ...o }).format(new Date(d)) : "—";
const fDT = (d) => fmt(d, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const fT = (d) => fmt(d, { hour: "2-digit", minute: "2-digit" });
const fFull = (d) => fmt(d, { dateStyle: "full", timeStyle: "medium" });
const h = (min) => (min / 60).toFixed(1);
const ago = (d) => {
  if (!d) return "—";
  const m = Math.round((Date.now() - new Date(d)) / 60000);
  if (m < 1) return "hace un momento"; if (m < 60) return `hace ${m} min`;
  const hh = Math.floor(m / 60); if (hh < 24) return `hace ${hh} h ${m % 60} min`;
  return `hace ${Math.floor(hh / 24)} d`;
};
const localDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (iso) => { const d = new Date(iso + "T12:00:00Z"); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };
const isoWeekValue = (iso) => {
  const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const y = d.getUTCFullYear(), w1 = new Date(Date.UTC(y, 0, 4));
  const w = 1 + Math.round(((d - w1) / 864e5 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7);
  return `${y}-W${String(w).padStart(2, "0")}`;
};
const weekToMonday = (v) => {
  const [y, w] = v.split("-W").map(Number);
  const jan4 = new Date(Date.UTC(y, 0, 4)); const mon = new Date(jan4);
  mon.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (w - 1) * 7);
  return mon.toISOString().slice(0, 10);
};
const name = (id, num) => S.names[id] || num || "—";
const toast = (msg) => { const t = $("toast"); t.textContent = msg; t.classList.remove("hidden"); setTimeout(() => t.classList.add("hidden"), 3200); };
const can = (p) => S.perms.has(p);
const NOTICE = CFG.dailyNotice ?? 8, ALERT = CFG.dailyAlert ?? 12;
/** Clase de alerta para las horas de un día (solo visible para RH). */
const dayAlert = (hours) => hours > ALERT ? "red" : hours > NOTICE ? "amber" : "";
const dayAlertText = (hours) => hours > ALERT ? `Sobre ${ALERT} h` : hours > NOTICE ? `Sobre ${NOTICE} h` : "";

async function rpc(fn, args) {
  const { data, error } = await sb.rpc(fn, args || {});
  if (error) {
    if (/JWT|expired|permiso/i.test(error.message) && error.code === "PGRST301") await logout();
    throw new Error(traducir(error.message));
  }
  return data;
}
const traducir = (m) => /permiso denegado|insufficient/i.test(m) ? "No tienes permiso para esta acción." : m;

// ---------------- Acceso y MFA ----------------
const show = (v) => { for (const x of ["v-login", "v-app"]) $(x).classList.toggle("hidden", x !== v); };
let mfa = { factorId: null };

async function route() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { show("v-login"); $("f-login").classList.remove("hidden"); $("f-mfa").classList.add("hidden"); return; }
  const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal.currentLevel === "aal2") return enter();
  show("v-login"); $("f-login").classList.add("hidden"); $("f-mfa").classList.remove("hidden");
  const { data: f } = await sb.auth.mfa.listFactors();
  const verified = (f?.totp || []).find((x) => x.status === "verified");
  if (verified) {
    mfa.factorId = verified.id;
    $("mfa-enroll").classList.add("hidden"); $("mfa-title").textContent = "Verificación en dos pasos";
  } else {
    for (const x of f?.all || []) if (x.status !== "verified") await sb.auth.mfa.unenroll({ factorId: x.id });
    const { data, error } = await sb.auth.mfa.enroll({ factorType: "totp", friendlyName: "Bitácora PEM " + Date.now() });
    if (error) { $("mfa-err").textContent = error.message; return; }
    mfa.factorId = data.id;
    $("mfa-qr").src = data.totp.qr_code; $("mfa-secret").textContent = data.totp.secret;
    $("mfa-enroll").classList.remove("hidden"); $("mfa-title").textContent = "Activa la verificación en dos pasos";
  }
  $("mfa-code").value = ""; $("mfa-code").focus();
}

$("f-login").addEventListener("submit", async (e) => {
  e.preventDefault(); $("l-err").textContent = "";
  const { error } = await sb.auth.signInWithPassword({ email: $("l-email").value.trim(), password: $("l-pass").value });
  if (error) { $("l-err").textContent = /invalid/i.test(error.message) ? "Correo o contraseña incorrectos." : error.message; return; }
  $("l-pass").value = ""; route();
});
$("f-mfa").addEventListener("submit", async (e) => {
  e.preventDefault(); $("mfa-err").textContent = "";
  const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: mfa.factorId, code: $("mfa-code").value.trim() });
  if (error) { $("mfa-err").textContent = "Código incorrecto o vencido. Intenta con el siguiente."; return; }
  route();
});
$("mfa-cancel").onclick = () => logout();
$("b-logout").onclick = () => logout();
async function logout() { clearInterval(S.liveTimer); await sb.auth.signOut(); location.reload(); }

// Cierre de sesión por inactividad (15 min)
const resetIdle = () => { clearTimeout(S.idle); S.idle = setTimeout(() => { toast("Sesión cerrada por inactividad."); logout(); }, 15 * 60000); };
["click", "keydown", "mousemove"].forEach((ev) => document.addEventListener(ev, resetIdle, { passive: true }));

async function enter() {
  try {
    S.me = await rpc("me");
    if (!S.me?.tenant) throw new Error("Tu usuario no está ligado a ninguna empresa. Pide a soporte que te dé acceso.");
    TZ = S.me.tenant.timezone || TZ;
    S.perms = new Set(S.me.permissions || []);
    $("who-name").textContent = S.me.tenant_user?.display_name || "";
    show("v-app"); resetIdle();
    const [workers, org] = await Promise.all([rpc("workers"), rpc("org")]);
    S.workers = workers || []; S.org = org || S.org;
    if (can("people.pii.read")) {
      try { for (const w of await rpc("worker_directory", { p_reason: "consulta del portal de RH" })) S.names[w.id] = w.full_name || w.employee_number; }
      catch { /* sin nombres: se muestran números de empleado */ }
    }
    fillSelects();
    $("nav").querySelector('[data-tab="equipos"]').classList.toggle("hidden", !can("devices.manage"));
    $("nav").querySelector('[data-tab="personal"]').classList.toggle("hidden", !can("people.manage"));
    $("nav").querySelector('[data-tab="accesos"]').classList.toggle("hidden", !can("roles.manage"));
    $("b-add-missing").classList.toggle("hidden", !can("labor.correct"));
    tab("vivo");
    refreshCorrBadge(); refreshDevBadge();
    await mustChangePassword();
  } catch (err) { show("v-login"); $("f-login").classList.remove("hidden"); $("f-mfa").classList.add("hidden"); $("l-err").textContent = err.message; await sb.auth.signOut(); }
}

async function reloadWorkers() {
  S.workers = (await rpc("workers")) || [];
  if (can("people.pii.read")) {
    try { for (const w of await rpc("worker_directory", { p_reason: "consulta del portal de RH" })) S.names[w.id] = w.full_name || w.employee_number; }
    catch { /* sin nombres */ }
  }
  fillSelects();
}

// ---------------- Navegación ----------------
document.querySelectorAll("#nav button").forEach((b) => b.onclick = () => tab(b.dataset.tab));
function tab(t) {
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("hidden", s.id !== "t-" + t));
  clearInterval(S.liveTimer);
  if (t === "vivo") { loadLive(); S.liveTimer = setInterval(() => { if (!document.hidden) loadLive(); }, 20000); }
  if (t === "jornadas") loadWeek();
  if (t === "persona") loadPerson();
  if (t === "personal") loadPeople();
  if (t === "equipos") loadDevices();
  if (t === "correcciones") { loadCorrections(); loadDisputes(); }
  if (t === "cumplimiento") initCompliance();
  if (t === "accesos") loadUsers();
}
function fillSelects() {
  const opts = S.workers.filter((w) => w.status === "active")
    .map((w) => `<option value="${w.id}">${esc(name(w.id, w.employee_number))} · ${esc(w.employee_number)}</option>`).join("");
  $("p-worker").innerHTML = opts; $("c-worker").innerHTML = opts;
  $("c-crew").innerHTML = S.org.crews.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
  $("w-crew").innerHTML = `<option value="">Sin cuadrilla</option>` + S.org.crews.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
  $("j-month").value = localDate().slice(0, 7);
  const today = localDate();
  $("j-week").value = isoWeekValue(today);
  $("p-to").value = today; $("p-from").value = addDays(today, -6);
}

// ---------------- En vivo ----------------
$("b-vivo").onclick = () => loadLive();
function liveAgo() {
  if (!S.liveAt) return;
  const s = Math.round((Date.now() - S.liveAt) / 1000);
  $("vivo-upd").textContent = `Actualizado ${s < 5 ? "ahora" : "hace " + s + " s"} · se actualiza cada 20 segundos`;
}
setInterval(liveAgo, 5000);
// Al volver a la ventana del portal, actualizar de inmediato.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !$("t-vivo").classList.contains("hidden")) loadLive();
  if (!document.hidden) { refreshCorrBadge(); refreshDevBadge(); }
});
async function loadLive() {
  try {
    const rows = await rpc("live_status");
    const working = (s) => ["EN_TURNO", "CAPACITACION", "LLAMADO_EXTRAORDINARIO", "EMERGENCIA_OPERATIVA"].includes(s);
    const stale = (r) => r.status && r.status !== "FUERA" && r.last_received_at && Date.now() - new Date(r.last_received_at) > 3 * 3600e3;
    const k = {
      turno: rows.filter((r) => working(r.status)).length,
      desc: rows.filter((r) => /^DESCANSO/.test(r.status || "")).length,
      tras: rows.filter((r) => r.status === "TRASLADO").length,
      fuera: rows.filter((r) => !r.status || r.status === "FUERA").length,
      stale: rows.filter(stale).length,
    };
    $("vivo-kpis").innerHTML = [
      ["En turno", k.turno, "var(--green)"], ["En descanso", k.desc, "var(--terra)"], ["En traslado", k.tras, "var(--olive)"],
      ["Fuera de jornada", k.fuera, "var(--slate)"], ["Sin enviar hace +3 h", k.stale, "var(--ocre)"],
    ].map(([l, v, c]) => `<div class="kpi" style="border-left-color:${c}"><b>${v}</b><span>${l}</span></div>`).join("");
    const crew = (id) => S.org.crews.find((c) => c.id === id)?.name || "Sin cuadrilla";
    $("vivo-list").innerHTML = rows.length ? rows.map((r) => `
      <div class="card" data-w="${r.worker_id}">
        <div class="st" style="background-image:linear-gradient(rgba(0,0,0,.28),rgba(0,0,0,.28)),url(assets/${statusTex(r.status)})">
          <span>${esc(STATUS[r.status] || "Sin registros")}</span>
          ${r.since ? `<span style="font-weight:500;font-size:12px">desde ${esc(fDT(r.since))}</span>` : ""}
        </div>
        <div class="bd">
          <div class="nm">${esc(name(r.worker_id, r.employee_number))}</div>
          <div class="meta">${esc(r.employee_number)} · ${esc(crew(r.crew_id))}</div>
          <div class="meta">Último envío: ${esc(ago(r.last_received_at))} ${r.confidence ? `<span class="pill ${r.confidence}" title="${esc(CONF[r.confidence])}">${r.confidence}</span>` : ""}</div>
          ${stale(r) ? `<div class="meta warn">Sin enviar datos hace más de 3 h (puede estar sin señal).</div>` : ""}
          ${r.lat != null ? `<div class="meta"><a href="https://www.google.com/maps?q=${r.lat},${r.lon}" target="_blank" rel="noopener" onclick="event.stopPropagation()">Ver ubicación del registro</a> (±${Math.round(r.accuracy_m || 0)} m)</div>` : ""}
        </div>
      </div>`).join("") : `<p class="muted">Aún no hay trabajadores activos.</p>`;
    $("vivo-list").querySelectorAll(".card").forEach((c) => c.onclick = () => { $("p-worker").value = c.dataset.w; tab("persona"); });
    S.liveAt = Date.now(); liveAgo();
  } catch (e) { toast(e.message); }
}

// ---------------- Jornadas por semana ----------------
$("j-week").onchange = () => loadWeek();
async function weekData() {
  const from = weekToMonday($("j-week").value), to = addDays(from, 6);
  const [days, weeks] = await Promise.all([rpc("workdays", { p_from: from, p_to: to }), rpc("weekly_summary", { p_from: from, p_to: to })]);
  return { from, to, days: days || [], weeks: weeks || [] };
}
async function loadWeek() {
  loadLocationAlert();
  try {
    const { from, days, weeks } = await weekData();
    const dates = [...Array(7)].map((_, i) => addDays(from, i));
    const head = dates.map((d) => `<th class="num">${esc(fmt(d + "T12:00:00Z", { weekday: "short", day: "numeric" }))}</th>`).join("");
    const byW = {};
    for (const d of days) (byW[d.worker_id] ||= {})[d.work_date] = d;
    const ids = [...new Set([...Object.keys(byW), ...weeks.map((w) => w.worker_id)])];
    const emp = (id) => S.workers.find((w) => w.id === id)?.employee_number;
    const limit = weeks[0]?.weekly_max_hours ?? CFG.weeklyLimit;
    const rows = ids.sort((a, b) => (emp(a) || "").localeCompare(emp(b) || "")).map((id) => {
      const wk = weeks.find((w) => w.worker_id === id) || {};
      const cells = dates.map((d) => {
        const x = byW[id]?.[d]; if (!x) return `<td class="num muted">—</td>`;
        const flag = x.has_disputes ? " ⚑" : x.closure_status !== "closed" ? " ·" : "";
        const hrs = x.work_minutes / 60, al = dayAlert(hrs);
        const tip = [x.closure_status === "closed" ? "Jornada cerrada" : "Jornada sin cerrar", dayAlertText(hrs)].filter(Boolean).join(" · ");
        return `<td class="num ${al}" title="${esc(tip)}">${h(x.work_minutes)}${flag}</td>`;
      }).join("");
      const tot = Number(wk.work_hours || 0), over = Math.max(tot - limit, 0);
      const travel = Object.values(byW[id] || {}).reduce((s, x) => s + (x.minutes_by_status?.TRASLADO || 0), 0);
      return `<tr class="click" data-w="${id}"><td><b>${esc(name(id, emp(id)))}</b><div class="muted small">${esc(emp(id) || "")}</div></td>${cells}
        <td class="num ${over > 0 ? "red" : ""}"><b>${tot.toFixed(1)}</b></td><td class="num">${h(travel)}</td>
        <td class="num ${over > 0 ? "red" : ""}">${over.toFixed(1)}</td>
        <td>${wk.min_confidence ? `<span class="pill ${wk.min_confidence}">${wk.min_confidence}</span>` : ""} ${wk.has_disputes ? `<span class="pill C">Inconformidad</span>` : ""}</td></tr>`;
    });
    $("j-table").innerHTML = `<thead><tr><th>Persona</th>${head}<th class="num">Total</th><th class="num">Traslado</th><th class="num">Sobre ${limit} h</th><th>Calidad</th></tr></thead>
      <tbody>${rows.join("") || `<tr><td colspan="12" class="empty">Sin registros en esta semana.</td></tr>`}</tbody>`;
    $("j-table").querySelectorAll("tr.click").forEach((r) => r.onclick = () => {
      $("p-worker").value = r.dataset.w; $("p-from").value = from; $("p-to").value = addDays(from, 6); tab("persona");
    });
    $("j-legend").innerHTML = `<span><i style="background:#fbf1e3;border:1px solid #e8cfa6"></i>Día sobre ${NOTICE} h</span>
      <span><i style="background:#fbe9e7;border:1px solid #f0b8b0"></i>Día sobre ${ALERT} h o semana sobre ${limit} h</span>
      <span>Alertas visibles solo para RH</span>`;
    $("j-note").innerHTML = `Horas de jornada por día. <b>·</b> jornada sin cerrar por el trabajador; <b>⚑</b> el trabajador manifestó inconformidad. ` +
      `El traslado se muestra aparte y no se suma al total mientras se define su tratamiento. ` +
      `“Sobre ${limit} h” solo indica el excedente frente al límite semanal legal vigente; su clasificación y pago se configurarán cuando RH confirme el esquema de jornada.`;
  } catch (e) { toast(e.message); }
}

$("b-excel").onclick = async () => {
  try {
    const { from, to, days, weeks } = await weekData();
    const emp = (id) => S.workers.find((w) => w.id === id)?.employee_number || "";
    const resumen = weeks.map((w) => ({
      "No. empleado": emp(w.worker_id), "Nombre": name(w.worker_id, ""), "Semana (lunes)": w.week_start,
      "Horas de jornada": Number(w.work_hours), "Horas en emergencia": Number(w.emergency_hours),
      "Límite semanal (h)": Number(w.weekly_max_hours), "Excedente sobre el límite (h)": Math.max(Number(w.work_hours) - Number(w.weekly_max_hours), 0),
      "Confianza mínima de hora": w.min_confidence, "Inconformidad": w.has_disputes ? "Sí" : "No",
      [`Días sobre ${NOTICE} h`]: days.filter((d) => d.worker_id === w.worker_id && d.work_minutes / 60 > NOTICE).length,
      [`Días sobre ${ALERT} h`]: days.filter((d) => d.worker_id === w.worker_id && d.work_minutes / 60 > ALERT).length,
    }));
    const diario = days.map((d) => ({
      "No. empleado": emp(d.worker_id), "Nombre": name(d.worker_id, ""), "Fecha": d.work_date,
      "Horas de jornada": +h(d.work_minutes), "Horas de descanso": +h(d.rest_minutes), "Horas de emergencia": +h(d.emergency_minutes),
      ...Object.fromEntries(Object.entries(d.minutes_by_status || {}).map(([k, v]) => [`${STATUS[k] || k} (h)`, +h(v)])),
      "Confianza mínima": d.min_confidence, "Cierre": { closed: "Cerrada", partial: "Parcial", open: "Abierta" }[d.closure_status] || d.closure_status,
      "Inconformidad": d.has_disputes ? "Sí" : "No", "Alerta": dayAlertText(d.work_minutes / 60),
    }));
    const notas = [
      { "Bitácora PEM": "Reporte de jornadas" }, { "Bitácora PEM": `Periodo: ${from} a ${to} (zona horaria ${TZ})` },
      { "Bitácora PEM": `Generado: ${fFull(new Date())} por ${S.me.tenant_user?.display_name || ""}` },
      { "Bitácora PEM": "Confianza de hora: A = verificada con servidor; B = reloj interno del equipo; C = hora del teléfono." },
      { "Bitácora PEM": "Cada registro está firmado por el dispositivo; su constancia individual se emite desde el portal." },
      { "Bitácora PEM": "El excedente sobre el límite es informativo; su clasificación se definirá con RH." },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resumen.length ? resumen : [{ "Sin datos": "" }]), "Resumen semanal");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(diario.length ? diario : [{ "Sin datos": "" }]), "Jornadas diarias");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(notas), "Notas");
    XLSX.writeFile(wb, `BitacoraPEM-jornadas-${from}.xlsx`);
  } catch (e) { toast(e.message); }
};

// ---------------- Por persona ----------------
$("b-persona").onclick = () => loadPerson();
$("p-worker").onchange = () => loadPerson();
async function loadPerson() {
  const w = $("p-worker").value; if (!w) { $("p-table").innerHTML = `<tr><td class="empty">No hay trabajadores.</td></tr>`; return; }
  try {
    const from = new Date($("p-from").value + "T00:00:00"), to = new Date($("p-to").value + "T23:59:59");
    const rows = (await rpc("worker_timeline", { p_worker: w, p_from: from.toISOString(), p_to: to.toISOString() })) || [];
    S.pRows = rows;
    rows.sort((a, b) => new Date(b.occurred_at) - new Date(a.occurred_at));
    $("p-table").innerHTML = `<thead><tr><th>Fecha y hora</th><th>Registro</th><th>Detalle</th><th>Hora</th><th>Recibido</th><th></th></tr></thead><tbody>` +
      (rows.map((r) => `<tr class="click" data-e="${r.event_id}">
        <td>${esc(fDT(r.occurred_at))}</td>
        <td>${r.status ? `<span class="dot" style="background:var(--${statusColor(r.status)})"></span>` : ""}${esc(TYPES[r.type_code] || r.type_code)}</td>
        <td>${esc(detail(r))}</td>
        <td><span class="pill ${r.confidence}" title="${esc(CONF[r.confidence])}">${r.confidence}</span></td>
        <td class="muted small">${esc(fDT(r.received_at))}</td>
        <td class="nowrap"><button class="btn ghost sm">Constancia</button>${r.type_code === "fp.jornada.status" && can("labor.correct") ? ` <button class="btn ghost sm" data-fix="${r.event_id}">Corregir</button>` : ""}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">Sin registros en el periodo.</td></tr>`) + "</tbody>";
    $("p-table").querySelectorAll("tr.click").forEach((r) => r.onclick = (ev) => {
      if (ev.target.dataset.fix) return openCorrection(w, rows.find((x) => x.event_id === ev.target.dataset.fix));
      openProof(r.dataset.e);
    });
  } catch (e) { toast(e.message); }
}
// Cómo se verificó a la persona en cada movimiento (app 0.3.13 en adelante).
const VERIF_SHORT = { huella: "verificado con huella/rostro", pin: "verificado con PIN", pin_rh: "verificado con PIN de RH", sin_verificacion: "⚠ sin verificación" };
const VERIF_LONG = {
  huella: "Huella o rostro, comprobado por el propio teléfono (el dato biométrico nunca sale del equipo; la empresa no lo recibe).",
  pin: "PIN personal del trabajador, comprobado en su teléfono.",
  pin_rh: "PIN asignado por Recursos Humanos, comprobado en la tablet de cuadrilla.",
  sin_verificacion: "No se pudo verificar a la persona (huella y PIN no disponibles). El registro se guardó para no impedir el registro de la jornada; conviene confirmarlo con el trabajador.",
};
function verifText(c) {
  if (c.type !== "fp.jornada.status") return "";
  const v = (c.payload || {}).verified;
  return v ? `<dt>Verificación de identidad</dt><dd>${esc(VERIF_LONG[v] || v)}</dd>`
           : `<dt>Verificación de identidad</dt><dd class="muted">No indicada (registro de una versión anterior de la app; el teléfono se abrió con PIN o huella).</dd>`;
}
function detail(r) {
  const p = r.payload || {};
  if (r.type_code === "fp.jornada.status") return (p.reason === "fin_de_jornada" ? "Fin de jornada → " : "") + (STATUS[p.status] || p.status || "") +
    (p.verified ? ` · ${VERIF_SHORT[p.verified] || p.verified}` : "");
  if (r.type_code === "fp.jornada.close") { const s = p.summary || {}; return `Jornada ${p.work_date || ""}: ${h(s.work_minutes || 0)} h de jornada, ${h(s.rest_minutes || 0)} h de descanso`; }
  if (r.type_code === "fp.jornada.ack") return p.response === "dispute" ? `Inconformidad: ${p.comment || "(sin comentario)"}` : "De acuerdo";
  if (r.type_code === "fp.ops.note") return p.text || "";
  if (r.type_code === "fp.location.late") { const t = Number(p.obtained_after_s || 0);
    return `Ubicación obtenida ${dur(t)} después del registro sin GPS (firmada aparte; el registro original no cambia)`; }
  if (r.type_code === "fp.admin.correction") {
    const rp = p.replacement || {};
    return `${CORR_ACTION[p.action] || p.action}: ${p.reason || ""}${rp.status ? ` → ${STATUS[rp.status] || rp.status} ${fDT(rp.occurred_at)}` : ""}`;
  }
  return "";
}

// ---------------- Constancia verificable ----------------
const b64 = (s) => Uint8Array.from(atob(String(s).replace(/\s/g, "")), (c) => c.charCodeAt(0));
const hex = (u) => [...new Uint8Array(u)].map((x) => x.toString(16).padStart(2, "0")).join("");
function derToRaw(der) {
  if (der.length === 64) return der;
  if (der[0] !== 0x30) throw new Error("firma inválida");
  let o = 2; if (der[1] & 0x80) o = 2 + (der[1] & 0x7f);
  const read = () => { const len = der[o + 1]; let v = der.slice(o + 2, o + 2 + len); o += 2 + len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1); const p = new Uint8Array(32); p.set(v, 32 - v.length); return p; };
  const r = read(), s = read(), out = new Uint8Array(64); out.set(r, 0); out.set(s, 32); return out;
}
async function verifyEvidence(ev) {
  const data = new TextEncoder().encode(ev.canonical);
  const hashOk = hex(await crypto.subtle.digest("SHA-256", data)) === ev.hash;
  let sigOk = false;
  try {
    const key = await crypto.subtle.importKey("spki", b64(ev.public_key_spki_b64.replace(/\s/g, "")), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    sigOk = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(b64(ev.signature_b64)), data);
  } catch { sigOk = false; }
  const c = JSON.parse(ev.canonical);
  const expectedPrev = Number(ev.seq) === 1 ? ev.genesis_hash : ev.prev_event_hash;
  const chainOk = !!expectedPrev && c.prev_hash === expectedPrev;
  return { hashOk, sigOk, chainOk, c };
}

const dur = (t) => t < 60 ? `${t} s` : `${Math.floor(t / 60)} min${t % 60 ? " " + (t % 60) + " s" : ""}`;
function locText(ev, c) {
  const l = c.location || {};
  if (ev.lat != null) {
    const src = { gps: "GPS", red: "red celular/wifi", reciente: "última posición del teléfono", gps_previo: "GPS activo antes del registro" }[l.source];
    const age = l.fix_at ? Math.round((new Date(ev.occurred_at) - new Date(l.fix_at)) / 1000) : null;
    const ageTxt = age != null && age > 10 ? `, tomada ${dur(age)} antes del registro` : "";
    return `${Number(ev.lat).toFixed(5)}, ${Number(ev.lon).toFixed(5)} (±${Math.round(ev.accuracy_m || 0)} m${src ? ", " + src : ""}${ageTxt}) · <a href="https://www.google.com/maps?q=${ev.lat},${ev.lon}" target="_blank" rel="noopener">ver mapa</a>`;
  }
  if (l.unavailable) return `Sin ubicación medida — motivo registrado por el teléfono: ${esc(LOC_WHY[l.unavailable] || l.unavailable)}` +
    (l.declared_site ? `. Ubicación DECLARADA de la tablet (no medida): ${esc(l.declared_site)}` : "") + lateText(ev);
  return "No se tomó ubicación (registro de una versión anterior de la app)";
}
// Ubicación complementaria ligada al registro (si el teléfono la obtuvo después).
function lateText(ev) {
  const late = (S.pRows || []).find((x) => x.type_code === "fp.location.late" && x.payload?.target_event_id === (ev.event_id || ev.id));
  if (!late) return ". Si el teléfono la obtiene después, aparece como «Ubicación complementaria» en el historial.";
  const t = Number(late.payload.obtained_after_s || 0);
  return `.<br><b>Ubicación complementaria:</b> obtenida ${dur(t)} después, a las ${esc(fT(late.occurred_at))}, en un registro firmado aparte` +
    (late.lat != null ? ` — ${Number(late.lat).toFixed(5)}, ${Number(late.lon).toFixed(5)} (±${Math.round(late.accuracy_m || 0)} m) · <a href="https://www.google.com/maps?q=${late.lat},${late.lon}" target="_blank" rel="noopener">ver mapa</a>` : " (sus coordenadas y su propia constancia están en esa fila del historial)") + ".";
}
async function openProof(id) {
  $("m-body").innerHTML = `<p class="muted">Verificando el registro…</p>`; $("modal").classList.remove("hidden");
  try {
    const [ev, anchor, att] = await Promise.all([
      rpc("event_evidence", { p_event: id }), rpc("event_proof", { p_event: id }).catch(() => null),
      rpc("event_attachments", { p_event: id }).catch(() => []),
    ]);
    const v = await verifyEvidence(ev);
    const c = v.c, ok = v.hashOk && v.sigOk && v.chainOk;
    const worker = S.workers.find((w) => w.id === c.actor_id) || S.workers.find((w) => w.id === c.worker_id) || {};
    const typeName = TYPES[c.type] || c.type;
    const what = c.type === "fp.jornada.status" ? STATUS[c.payload?.reason === "fin_de_jornada" ? "FUERA" : c.payload?.status] || c.payload?.status : detail({ type_code: c.type, payload: c.payload });
    const mark = (b, pend) => b ? `<span class="ok">✓</span>` : pend ? `<span class="pend">…</span>` : `<span class="bad">✗</span>`;
    const anchored = anchor?.anchored === true;
    const photos = [];
    for (const a of att || []) if (a.path) {
      const { data } = await sb.storage.from("evidence").createSignedUrl(a.path, 300);
      if (data?.signedUrl) photos.push(`<img src="${esc(data.signedUrl)}" alt="Evidencia">`);
    }
    $("m-body").innerHTML = `
      <div class="cons-head"><img src="assets/pem-blanco-sin-descriptor.png" alt="PEM"><div><b>Constancia de registro de jornada</b><span>Bitácora PEM · emitida ${esc(fFull(new Date()))}</span></div></div>
      <div class="verdict ${ok ? "ok" : "bad"}">${ok ? "El registro está íntegro: no ha sido modificado desde que el dispositivo lo firmó." : "ATENCIÓN: la verificación no fue satisfactoria. Consulte a soporte antes de usar este registro."}</div>
      <dl class="kv">
        <dt>Trabajador</dt><dd>${esc(name(worker.id, worker.employee_number))} · ${esc(worker.employee_number || "")}</dd>
        <dt>Registro</dt><dd>${esc(typeName)}${what ? " — " + esc(what) : ""}</dd>
        <dt>Fecha y hora del registro</dt><dd>${esc(fFull(ev.occurred_at))}</dd>
        <dt>Calidad de la hora</dt><dd><span class="pill ${ev.confidence}">${ev.confidence}</span> ${esc(CONF[ev.confidence])}</dd>
        <dt>Hora que marcaba el teléfono</dt><dd>${esc(fFull(ev.device_clock_at))}</dd>
        <dt>Recibido en el servidor</dt><dd>${esc(fFull(ev.received_at))}</dd>
        <dt>Ubicación al registrar</dt><dd>${locText(ev, c)}</dd>
        ${verifText(c)}
        <dt>Dispositivo</dt><dd>${esc(ev.device_model || "")} · ${ev.device_mode === "kiosk" ? "tablet de cuadrilla" : "teléfono personal"} · registro n.º ${esc(ev.seq)}</dd>
      </dl>
      ${photos.length ? `<h3>Fotografías de evidencia</h3><div class="photos">${photos.join("")}</div>` : ""}
      <h3 style="margin-top:18px">Verificaciones realizadas en este navegador</h3>
      <ul class="checks">
        <li>${mark(v.hashOk)}<div><b>Huella digital</b><div class="muted small">El contenido del registro produce exactamente la huella SHA-256 guardada.</div></div></li>
        <li>${mark(v.sigOk)}<div><b>Firma del dispositivo</b><div class="muted small">Firmado con la llave protegida del equipo (ECDSA P-256); nadie más pudo firmarlo.</div></div></li>
        <li>${mark(v.chainOk)}<div><b>Cadena de registros</b><div class="muted small">Enlazado con el registro anterior del mismo equipo; no se insertó ni borró nada entre ellos.</div></div></li>
        <li>${mark(anchored, true)}<div><b>Sello diario</b><div class="muted small">${anchored ? `Incluido en el sello del ${esc(anchor.anchor_date)} (raíz ${esc((anchor.tenant_root || "").slice(0, 16))}…).` : "Pendiente: el sello diario se activará en producción."}</div></div></li>
      </ul>
      <details><summary class="muted small">Datos técnicos para peritaje</summary>
        <dl class="kv mono">
          <dt>ID del registro</dt><dd>${esc(ev.event_id)}</dd><dt>Huella SHA-256</dt><dd>${esc(ev.hash)}</dd>
          <dt>Huella anterior</dt><dd>${esc(c.prev_hash)}</dd><dt>Firma (DER, base64)</dt><dd>${esc(ev.signature_b64)}</dd>
          <dt>Llave pública (SPKI)</dt><dd>${esc(ev.public_key_spki_b64)}</dd><dt>Contenido canónico (RFC 8785)</dt><dd>${esc(ev.canonical)}</dd>
        </dl>
      </details>
      <p class="note">Esta constancia se generó a partir del registro electrónico de jornada de Bitácora PEM. Cualquier persona puede repetir las verificaciones con los datos técnicos anteriores y herramientas criptográficas estándar.</p>
      <div class="row gap no-print" style="margin-top:14px"><button class="btn primary" onclick="window.print()">Imprimir o guardar PDF</button></div>`;
  } catch (e) { $("m-body").innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
const closeModal = () => { if (!$("modal").dataset.locked) $("modal").classList.add("hidden"); };
$("m-close").onclick = closeModal;
$("modal").onclick = (e) => { if (e.target.id === "modal") closeModal(); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

// ---------------- Personal ----------------
const TYPE = { field: "Campo", office: "Oficina" };
async function loadPeople() {
  const crew = (id) => S.org.crews.find((c) => c.id === id)?.name || "—";
  let admin = [];
  try { admin = (await rpc("workers_admin")) || []; } catch { /* sin permiso */ }
  const info = Object.fromEntries(admin.map((a) => [a.id, a]));
  const showOff = $("w-show-off")?.checked;
  const all = [...S.workers].sort((a, b) => a.employee_number.localeCompare(b.employee_number));
  const off = all.filter((w) => w.status !== "active").length;
  const rows = all.filter((w) => showOff || w.status === "active");
  $("w-table").innerHTML = `<thead><tr><th>Número</th><th>Nombre</th><th>Tipo</th><th>Cuadrilla</th><th>Estado</th><th></th></tr></thead><tbody>` +
    (rows.map((w) => {
      const i = info[w.id] || {}; const fresh = i.events === 0 && i.devices === 0;
      const act = w.status === "active";
      return `<tr class="${act ? "" : "off"}">
      <td>${esc(w.employee_number)}</td><td><b>${esc(S.names[w.id] || "—")}</b>${i.events != null ? `<div class="muted small">${i.events} registro${i.events === 1 ? "" : "s"}</div>` : ""}</td>
      <td>${esc(TYPE[w.worker_type] || w.worker_type)}</td><td>${esc(crew(w.crew_id))}</td>
      <td>${act ? `<span class="pill A">Activo</span>` : `<span class="pill C">Baja</span>`}</td>
      <td><div class="row gap">${act ? `<button class="btn ghost sm" data-pin="${w.id}">Cambiar PIN</button>
        <button class="btn ghost sm" data-off="${w.id}">Dar de baja</button>` : `<button class="btn ghost sm" data-on="${w.id}">Reactivar</button>`}
        ${fresh ? `<button class="btn danger sm" data-del="${w.id}">Eliminar</button>` : ""}</div></td></tr>`;
    }).join("") || `<tr><td colspan="6" class="empty">Aún no hay trabajadores.</td></tr>`) + "</tbody>";
  $("w-off-note").innerHTML = off ? `<label class="inline"><input type="checkbox" id="w-show-off" ${showOff ? "checked" : ""}> Mostrar dados de baja (${off})</label>` : "";
  if ($("w-show-off")) $("w-show-off").onchange = loadPeople;
  const T = $("w-table");
  T.querySelectorAll("button[data-pin]").forEach((b) => b.onclick = async () => {
    const pin = prompt("Nuevo PIN de 6 dígitos para la tablet de cuadrilla:");
    if (pin === null) return;
    if (!/^\d{6}$/.test(pin)) { toast("El PIN debe tener 6 dígitos."); return; }
    try { await rpc("set_worker_pin", { p_worker: b.dataset.pin, p_pin: pin }); toast("PIN actualizado. La tablet lo recibe al sincronizar."); }
    catch (e) { toast(e.message); }
  });
  T.querySelectorAll("button[data-off]").forEach((b) => b.onclick = async () => {
    const who = S.names[b.dataset.off] || "este trabajador";
    const reason = prompt(`Dar de baja a ${who}.\n\nSu historial se conserva completo y puede reactivarse. Deja de aparecer en En vivo y en las tablets.\n\nMotivo (queda en la bitácora):`);
    if (!reason || !reason.trim()) return;
    try { await rpc("set_worker_status", { p_worker: b.dataset.off, p_status: "inactive", p_reason: reason.trim() });
      toast("Trabajador dado de baja. Si ya no usará su teléfono, dalo de baja también en Dispositivos.");
      await reloadWorkers(); loadPeople(); } catch (e) { toast(e.message); }
  });
  T.querySelectorAll("button[data-on]").forEach((b) => b.onclick = async () => {
    try { await rpc("set_worker_status", { p_worker: b.dataset.on, p_status: "active", p_reason: "reactivado" });
      toast("Trabajador reactivado."); await reloadWorkers(); loadPeople(); } catch (e) { toast(e.message); }
  });
  T.querySelectorAll("button[data-del]").forEach((b) => b.onclick = async () => {
    const who = S.names[b.dataset.del] || "este trabajador";
    if (!confirmTyped(`Eliminar a ${who} por completo.\n\nSolo es posible porque nunca registró nada. No se puede deshacer.\n\nEscribe ELIMINAR para confirmar:`)) return;
    try { await rpc("delete_worker", { p_worker: b.dataset.del }); toast("Trabajador eliminado."); await reloadWorkers(); loadPeople(); }
    catch (e) { toast(e.message); }
  });
}
const confirmTyped = (msg) => (prompt(msg) || "").trim().toUpperCase() === "ELIMINAR";
$("f-worker").addEventListener("submit", async (e) => {
  e.preventDefault(); $("w-err").textContent = "";
  try {
    await rpc("create_worker_full", {
      p_employee_number: $("w-num").value.trim(), p_full_name: $("w-name").value.trim(),
      p_worker_type: $("w-type").value, p_pin: $("w-pin").value.trim() || null, p_crew: $("w-crew").value || null,
    });
    toast("Trabajador dado de alta.");
    $("f-worker").reset();
    await reloadWorkers(); loadPeople();
  } catch (err) {
    $("w-err").textContent = /duplicate|unique/i.test(err.message) ? "Ese número de empleado ya existe." : err.message;
  }
});

// ---------------- Expediente mensual ----------------
$("b-exp").onclick = async () => {
  const month = $("j-month").value; if (!month) return;
  const btn = $("b-exp"); btn.disabled = true; btn.textContent = "Generando…";
  try {
    const first = month + "-01";
    const next = new Date(first + "T12:00:00Z"); next.setUTCMonth(next.getUTCMonth() + 1);
    const last = addDays(next.toISOString().slice(0, 10), -1);
    const from = new Date(first + "T00:00:00"), to = new Date(last + "T23:59:59.999");
    const [days, weeks, events] = await Promise.all([
      rpc("workdays", { p_from: first, p_to: last }),
      rpc("weekly_summary", { p_from: mondayOf(first), p_to: last }),
      rpc("events_export", { p_from: from.toISOString(), p_to: to.toISOString() }),
    ]);
    const emp = (id) => S.workers.find((w) => w.id === id)?.employee_number || "";
    const dateTime = (d) => d ? fmt(d, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
    const resumen = (weeks || []).map((w) => ({
      "No. empleado": emp(w.worker_id), "Nombre": name(w.worker_id, ""), "Semana (lunes)": w.week_start,
      "Horas de jornada": Number(w.work_hours), "Horas en emergencia": Number(w.emergency_hours),
      "Límite semanal (h)": Number(w.weekly_max_hours),
      "Excedente sobre el límite (h)": Math.max(Number(w.work_hours) - Number(w.weekly_max_hours), 0),
      "Confianza mínima de hora": w.min_confidence, "Inconformidad": w.has_disputes ? "Sí" : "No",
      [`Días sobre ${NOTICE} h`]: (days || []).filter((d) => d.worker_id === w.worker_id && d.work_minutes / 60 > NOTICE).length,
      [`Días sobre ${ALERT} h`]: (days || []).filter((d) => d.worker_id === w.worker_id && d.work_minutes / 60 > ALERT).length,
    }));
    const diario = (days || []).map((d) => ({
      "No. empleado": emp(d.worker_id), "Nombre": name(d.worker_id, ""), "Fecha": d.work_date,
      "Horas de jornada": +h(d.work_minutes), "Horas de descanso": +h(d.rest_minutes), "Horas de emergencia": +h(d.emergency_minutes),
      ...Object.fromEntries(Object.entries(d.minutes_by_status || {}).map(([k, v]) => [`${STATUS[k] || k} (h)`, +h(v)])),
      "Confianza mínima": d.min_confidence, "Cierre": { closed: "Cerrada", partial: "Parcial", open: "Abierta" }[d.closure_status] || d.closure_status,
      "Inconformidad": d.has_disputes ? "Sí" : "No", "Alerta": dayAlertText(d.work_minutes / 60),
    }));
    const registros = (events || []).map((e) => ({
      "No. empleado": emp(e.worker_id), "Nombre": name(e.worker_id, ""), "Fecha y hora": dateTime(e.occurred_at),
      "Registro": TYPES[e.type_code] || e.type_code, "Detalle": detail({ type_code: e.type_code, payload: e.payload }),
      "Calidad de hora": e.confidence, "Recibido": dateTime(e.received_at),
      "Ubicación": e.lat != null ? `${Number(e.lat).toFixed(5)}, ${Number(e.lon).toFixed(5)}` : "",
      "Motivo sin ubicación": e.lat != null ? "" : (LOC_WHY[e.loc_unavailable || "sin_dato"] || e.loc_unavailable),
      "Dispositivo": e.device_id, "N.º en el dispositivo": e.seq, "Huella SHA-256": e.hash, "ID del registro": e.event_id,
    }));
    const notas = [
      `Expediente de registro electrónico de jornada · ${S.me.tenant?.name || ""}`,
      `Periodo: ${first} a ${last} (zona horaria ${TZ})`,
      `Generado: ${fFull(new Date())} por ${S.me.tenant_user?.display_name || ""}`,
      `Personas: ${new Set((events || []).map((e) => e.worker_id)).size} · Registros: ${(events || []).length}`,
      "Base legal: artículo 132, fracción XXXIV, de la Ley Federal del Trabajo.",
      "Calidad de hora: A = verificada con servidor; B = reloj interno del equipo; C = hora del teléfono.",
      "Cada registro está firmado por el dispositivo (ECDSA P-256) y encadenado; su constancia individual se emite desde el portal con el ID del registro.",
      "La huella SHA-256 de este archivo quedó anotada en la bitácora de auditoría de Bitácora PEM al generarlo.",
      "El excedente sobre el límite semanal es informativo; su clasificación la define Recursos Humanos.",
    ].map((t) => ({ "Bitácora PEM": t }));
    const wb = XLSX.utils.book_new();
    const sheet = (rows) => XLSX.utils.json_to_sheet(rows.length ? rows : [{ "Sin datos": "" }]);
    XLSX.utils.book_append_sheet(wb, sheet(notas), "Notas");
    XLSX.utils.book_append_sheet(wb, sheet(resumen), "Resumen semanal");
    XLSX.utils.book_append_sheet(wb, sheet(diario), "Jornadas diarias");
    XLSX.utils.book_append_sheet(wb, sheet(registros), "Registros");
    const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" });
    const digest = hex(await crypto.subtle.digest("SHA-256", bytes));
    await rpc("log_export", { p_kind: "monthly", p_period: month, p_sha256: digest, p_rows: registros.length });
    const fname = `BitacoraPEM-expediente-${month}.xlsx`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    a.download = fname; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $("m-body").innerHTML = `
      <div class="cons-head"><img src="assets/pem-blanco-sin-descriptor.png" alt="PEM"><div><b>Expediente del mes ${esc(month)}</b><span>Bitácora PEM · generado ${esc(fFull(new Date()))}</span></div></div>
      <div class="verdict ok">Se descargó ${esc(fname)} con ${registros.length} registros.</div>
      <dl class="kv"><dt>Huella SHA-256 del archivo</dt><dd class="mono">${digest}</dd>
      <dt>Constancia</dt><dd>La huella quedó anotada en la bitácora de auditoría. Si alguien modifica el archivo, la huella ya no coincide.</dd></dl>
      <p class="note">Guárdalo en la carpeta de expedientes de RH (por ejemplo, SharePoint de PEM) junto con esta huella. Conserva cada expediente durante la relación laboral y al menos un año después.</p>
      <div class="row gap no-print" style="margin-top:14px"><button class="btn primary" onclick="window.print()">Imprimir esta hoja</button></div>`;
    $("modal").classList.remove("hidden");
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; btn.textContent = "Expediente del mes"; }
};

// ---------------- Dispositivos ----------------
$("c-mode").onchange = () => {
  const k = $("c-mode").value === "kiosk";
  $("c-w-wrap").classList.toggle("hidden", k); $("c-crew-wrap").classList.toggle("hidden", !k);
};
let codeTimer = null;
$("b-code").onclick = async () => {
  $("c-err").textContent = ""; $("b-code").disabled = true;
  try {
    const k = $("c-mode").value === "kiosk";
    const r = await rpc("create_enrollment_code", k ? { p_mode: "kiosk", p_crew: $("c-crew").value } : { p_mode: "personal", p_worker: $("c-worker").value });
    $("c-code").textContent = r.code.replace(/(.{5})/, "$1 "); $("c-out").classList.remove("hidden");
    clearInterval(codeTimer);
    const tick = () => {
      const s = Math.max(0, Math.round((new Date(r.expires_at) - Date.now()) / 1000));
      $("c-exp").textContent = s ? `Captúralo en la app${k ? "" : " o en el registro web"}. Vence en ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}.` : "Código vencido. Genera otro.";
      if (!s) clearInterval(codeTimer);
    };
    tick(); codeTimer = setInterval(tick, 1000);
  } catch (e) { $("c-err").textContent = e.message; } finally { $("b-code").disabled = false; }
};
async function loadUsage() {
  if (!can("audit.read")) return;
  try {
    const u = await rpc("storage_usage");
    const mb = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0);
    const item = (label, used, limit, extra) => {
      const p = Math.min(100, used / limit * 100), cls = p >= 90 ? "bad" : p >= 80 ? "warn" : "";
      return `<div><b>${label}</b><div class="bar ${cls}"><i style="width:${Math.max(p, 1)}%"></i></div>
        <div class="muted small">${mb(used)} MB de ${mb(limit)} MB (${p.toFixed(1)}%)${extra}</div>
        ${p >= 80 ? `<div class="warn small">Se acerca al límite del plan gratuito: conviene pasar a Supabase Pro.</div>` : ""}</div>`;
    };
    $("usage").innerHTML = item("Espacio de registros", u.db_bytes, u.db_limit_bytes, ` · ${Number(u.events).toLocaleString("es-MX")} registros`) +
      item("Espacio de fotos de evidencia", u.files_bytes, u.files_limit_bytes, "");
    $("usage").classList.remove("hidden");
  } catch { /* sin permiso: no se muestra */ }
}
// ---------------- Problemas reportados desde la app o el registro web ----------------
async function loadProblems() {
  const box = $("problems");
  try {
    const rows = (await rpc("problem_reports", { p_status: "open" })) || [];
    if (!rows.length) { box.classList.add("hidden"); return; }
    box.innerHTML = `<h3>Problemas reportados por el personal · ${rows.length} abierto${rows.length === 1 ? "" : "s"}</h3>
      <p class="muted small">Llegan desde «Reportar un problema» en la app o el registro web, con los datos técnicos del equipo. Atiéndelos y ciérralos con la solución que diste.</p>
      <table class="grid"><thead><tr><th>Cuándo</th><th>Quién</th><th>Qué pasó</th><th>Equipo</th><th></th></tr></thead><tbody>` +
      rows.map((r) => {
        const w = S.workers.find((x) => x.id === r.worker_id) || {};
        const dg = r.diagnostics || {};
        const tech = [dg.app_version && `v${dg.app_version}`, dg.pending ? `${dg.pending} por enviar` : "",
          dg.last_error && `error: ${dg.last_error}`, dg.location_issue && `ubicación: ${LOC_WHY[dg.location_issue] || dg.location_issue}`]
          .filter(Boolean).join(" · ");
        return `<tr><td>${esc(fDT(r.created_at))}</td><td><b>${esc(r.worker_id ? name(r.worker_id, w.employee_number) : "—")}</b></td>
          <td>${esc(r.message)}${tech ? `<div class="muted small">${esc(tech)}</div>` : ""}</td>
          <td class="small">${esc(r.device_model || "")}${r.platform === "web" ? " · Registro web" : r.device_mode === "kiosk" ? " · Tablet" : ""}</td>
          <td><button class="btn sm" data-p="${r.id}">Cerrar</button></td></tr>`;
      }).join("") + "</tbody></table>";
    box.querySelectorAll("button[data-p]").forEach((b) => b.onclick = async () => {
      const res = prompt("¿Qué se hizo para resolverlo? (queda en la bitácora)");
      if (!res || res.trim().length < 3) return;
      try { await rpc("close_problem", { p_id: b.dataset.p, p_resolution: res.trim() }); toast("Problema cerrado. El trabajador verá la respuesta en su app."); loadProblems(); refreshDevBadge(); }
      catch (e) { toast(e.message); }
    });
    box.classList.remove("hidden");
  } catch { box.classList.add("hidden"); /* sin permiso */ }
}
async function loadDevices() {
  loadUsage();
  loadProblems();
  try {
    const rows = (await rpc("devices")) || [];
    const sites = Object.fromEntries(((await rpc("device_sites").catch(() => [])) || []).map((x) => [x.id, x.site_label]));
    const owner = (await rpc("live_status")).reduce((m, r) => (r.device_id && (m[r.device_id] = name(r.worker_id, r.employee_number)), m), {});
    $("d-table").innerHTML = `<thead><tr><th>Equipo</th><th>Usado por</th><th>Estado</th><th>Registros</th><th>Último envío</th><th></th></tr></thead><tbody>` +
      (rows.map((d) => `<tr>
        <td><b>${esc(d.model || d.platform || "Equipo")}</b><div class="muted small">${d.mode === "kiosk" ? "Tablet de cuadrilla" : d.platform === "web" ? "Registro web" : "Teléfono personal"} · alta ${esc(fDT(d.enrolled_at))}${d.app_version ? ` · v${esc(String(d.app_version).replace(/^v/, ""))}` : ""}</div>${d.mode === "kiosk" && d.status === "active" ? `<div class="small">Sitio fijo: <b>${esc(sites[d.id] || "sin definir")}</b> <button class="link" data-site="${d.id}" data-cur="${esc(sites[d.id] || "")}">${sites[d.id] ? "Cambiar" : "Definir"}</button></div>` : ""}</td>
        <td>${esc(owner[d.id] || "—")}</td>
        <td>${d.status === "active" ? `<span class="pill A">Activo</span>` : `<span class="pill C">${esc(d.status === "revoked" ? "Dado de baja" : d.status)}</span>`}</td>
        <td class="num">${esc(d.last_seq ?? 0)}</td><td>${esc(ago(d.last_received_at))}</td>
        <td>${d.status === "active" ? `<button class="btn danger sm" data-d="${d.id}">Dar de baja</button>` : ""}</td></tr>`).join("") ||
        `<tr><td colspan="6" class="empty">Sin dispositivos registrados.</td></tr>`) + "</tbody>";
    $("d-table").querySelectorAll("button[data-site]").forEach((b) => b.onclick = async () => {
      const v = prompt("¿Dónde está fija esta tablet? Ej.: Estación de compresión 2, Reynosa.\nSi un registro no logra GPS, se anota este sitio como ubicación DECLARADA (no medida). Déjalo vacío para quitarlo.", b.dataset.cur);
      if (v === null) return;
      try { await rpc("set_device_site", { p_device: b.dataset.site, p_label: v }); toast("Sitio guardado. La tablet lo recibe al sincronizar."); loadDevices(); }
      catch (e) { toast(e.message); }
    });
    $("d-table").querySelectorAll("button[data-d]").forEach((b) => b.onclick = async () => {
      const reason = prompt("Motivo de la baja (queda en la bitácora). Ej.: teléfono extraviado, cambio de equipo:");
      if (!reason || !reason.trim()) return;
      try { await rpc("revoke_device", { p_device: b.dataset.d, p_reason: reason.trim() }); toast("Dispositivo dado de baja."); loadDevices(); }
      catch (e) { toast(e.message); }
    });
  } catch (e) { toast(e.message); }
}

// ---------------- Registros sin ubicación (alerta para RH) ----------------
async function loadLocationAlert() {
  try {
    const to = new Date(), from = new Date(Date.now() - 30 * 86400000);
    const rows = ((await rpc("location_coverage", { p_from: from.toISOString(), p_to: to.toISOString() })) || []).filter((r) => r.without > 0);
    const box = $("loc-alert");
    if (!rows.length) { box.classList.add("hidden"); return; }
    box.innerHTML = `<h3>Registros sin ubicación · últimos 30 días</h3>
      <p class="muted small">Desde la versión 0.3.4 cada registro guarda la ubicación o el motivo por el que no se pudo tomar. Pide a quien tenga varios que encienda el GPS y dé permiso a la app.</p>
      <table class="grid"><thead><tr><th>Trabajador</th><th class="num">Sin ubicación</th><th class="num">De</th><th>Motivos</th></tr></thead><tbody>` +
      rows.map((r) => {
        const w = S.workers.find((x) => x.id === r.worker_id) || {};
        const pct = r.without / r.total;
        return `<tr><td><b>${esc(name(r.worker_id, w.employee_number))}</b></td>
          <td class="num ${pct >= 0.3 ? "red" : pct > 0 ? "amber" : ""}">${r.without}</td><td class="num">${r.total}</td>
          <td class="small">${Object.entries(r.reasons || {}).map(([k, n]) => `${esc(LOC_WHY[k] || k)}: ${n}`).join(" · ")}</td></tr>`;
      }).join("") + "</tbody></table>";
    box.classList.remove("hidden");
  } catch { /* sin permiso */ }
}

// ---------------- Cumplimiento: simulacro de inspección ----------------
const LIMITS = [{ y: 2026, max: 48, cap: 9 }, { y: 2027, max: 46, cap: 9 }, { y: 2028, max: 44, cap: 10 }, { y: 2029, max: 42, cap: 11 }, { y: 2030, max: 40, cap: 12 }];
function initCompliance() {
  const today = localDate();
  if (!$("i-to").value) { $("i-to").value = today; $("i-from").value = addDays(today, -29); }
  if (!$("s-n").value) $("s-n").value = S.workers.filter((w) => w.status === "active").length || 1;
}
const integrityText = (c) => {
  if (c == null) return "revisión completa";
  if (typeof c !== "object") return `${c} registros revisados`;
  const parts = [];
  if (c.events != null) parts.push(`${c.events} registros de jornada`);
  if (c.audit != null) parts.push(`${c.audit} entradas de auditoría`);
  return (parts.join(" y ") || "revisión completa") + " revisados";
};
const LIGHT = { ok: ["Cumple", "A"], warn: ["Atender", "B"], bad: ["Riesgo", "C"], info: ["Pendiente", ""] };
$("b-insp").onclick = async () => {
  const btn = $("b-insp"); btn.disabled = true; btn.textContent = "Revisando…";
  try {
    const from = $("i-from").value, to = $("i-to").value;
    const tFrom = new Date(from + "T00:00:00"), tTo = new Date(to + "T23:59:59.999");
    const [all, days, weeks, corr, cov, integ] = await Promise.all([
      rpc("events_export", { p_from: "2026-01-01T00:00:00Z", p_to: new Date().toISOString() }),
      rpc("workdays", { p_from: from, p_to: to }),
      rpc("weekly_summary", { p_from: mondayOf(from), p_to: to }),
      rpc("correction_requests").catch(() => []),
      rpc("location_coverage", { p_from: tFrom.toISOString(), p_to: tTo.toISOString() }).catch(() => []),
      rpc("integrity_reports", { p_limit: 1 }).catch(() => []),
    ]);
    const active = S.workers.filter((w) => w.status === "active");
    const ev = (all || []);
    const inPeriod = ev.filter((e) => new Date(e.occurred_at) >= tFrom && new Date(e.occurred_at) <= tTo);
    const has = (wid, type, pred = () => true) => ev.some((e) => e.worker_id === wid && e.type_code === type && pred(e));
    const nm = (w) => name(w.id, w.employee_number);
    const list = (ws) => ws.length ? ws.slice(0, 8).map(nm).join(", ") + (ws.length > 8 ? ` y ${ws.length - 8} más` : "") : "";
    const checks = [];
    const add = (title, level, detail, law) => checks.push({ title, level, detail, law });

    const noReg = active.filter((w) => !inPeriod.some((e) => e.worker_id === w.id && e.type_code === "fp.jornada.status"));
    add("Registro electrónico de inicio y fin de jornada", noReg.length === 0 ? "ok" : noReg.length <= Math.max(1, active.length * 0.1) ? "warn" : "bad",
      noReg.length ? `${noReg.length} de ${active.length} sin registros en el periodo: ${list(noReg)}. Si estuvieron de vacaciones o incapacidad, documéntalo.` : `Las ${active.length} personas activas tienen registros en el periodo.`, "LFT art. 132 fr. XXXIV");
    const noAgr = active.filter((w) => !has(w.id, "fp.admin.agreement", (e) => e.payload?.role === "worker"));
    add("Convenio de registro electrónico aceptado por el trabajador", noAgr.length ? "bad" : "ok",
      noAgr.length ? `Falta en ${noAgr.length}: ${list(noAgr)}. Sin convenio, el registro pierde fuerza como prueba plena.` : "Todos lo aceptaron en la app.", "LFT art. 132 fr. XXXIV");
    add("Convenio firmado por la empresa (representante legal)", "info",
      "Se firma una sola vez en papel o con e.firma y se archiva con el expediente. Confirma con RH que esté firmado y vigente.", "LFT art. 132 fr. XXXIV");
    const noCons = active.filter((w) => !has(w.id, "fp.admin.consent"));
    add("Aviso de privacidad aceptado", noCons.length ? "warn" : "ok",
      noCons.length ? `Falta en ${noCons.length}: ${list(noCons)}.` : "Todos lo aceptaron en la app.", "LFPDPPP");
    const open = (days || []).filter((d) => d.closure_status === "open" && d.work_date < localDate());
    add("Jornadas cerradas y firmadas por el trabajador", open.length === 0 ? "ok" : open.length <= 5 ? "warn" : "bad",
      open.length ? `Jornadas sin cierre del trabajador: ${open.length}. Recuerda a la cuadrilla «Cerrar mi día».` : "Todas las jornadas pasadas tienen cierre.", "Buena práctica probatoria");
    const dsp = ((await rpc("disputes", { p_from: tFrom.toISOString(), p_to: tTo.toISOString() }).catch(() => [])) || []);
    const openDsp = dsp.filter((d) => !d.review_status);
    add("Inconformidades del trabajador atendidas", openDsp.length ? "warn" : "ok",
      openDsp.length ? `Sin responder: ${openDsp.length} de ${dsp.length}. RH las responde en «Correcciones e inconformidades».`
        : dsp.length ? `Las ${dsp.length} inconformidades del periodo tienen respuesta de RH.` : "Sin inconformidades en el periodo.", "LFT art. 784 (carga de la prueba)");
    const over = (weeks || []).filter((w) => Number(w.work_hours) > Number(w.weekly_max_hours));
    const overCap = (weeks || []).filter((w) => Number(w.work_hours) > Number(w.weekly_max_hours) + (LIMITS.find((l) => l.max === Number(w.weekly_max_hours))?.cap ?? 9));
    add("Semanas dentro del límite legal", overCap.length ? "bad" : over.length ? "warn" : "ok",
      overCap.length ? `Semanas que pasan el límite más el tiempo extra permitido: ${overCap.length}. Revisa la distribución de la jornada.`
        : over.length ? `Semanas que pasan el límite semanal: ${over.length}; ese excedente debe estar autorizado y pagado como tiempo extra.` : "Ninguna semana pasa el límite.", "LFT arts. 61, 66 y 68");
    const d12 = (days || []).filter((d) => d.work_minutes / 60 > 12);
    add(`Días de más de 12 horas`, d12.length ? "warn" : "ok",
      d12.length ? `Días: ${d12.length}. En operación 24/7 puede justificarse, pero conviene tenerlo documentado (orden de llamado o emergencia).` : "Ninguno en el periodo.", "LFT arts. 65 y 66");
    const tot = (cov || []).reduce((a, r) => a + r.total, 0), sin = (cov || []).reduce((a, r) => a + r.without, 0);
    add("Ubicación en cada registro", !tot ? "info" : sin / tot <= 0.05 ? "ok" : sin / tot <= 0.25 ? "warn" : "bad",
      tot ? `${sin} de ${tot} registros sin ubicación (${Math.round(sin / tot * 100)}%). Desde la v0.3.4 cada uno guarda el motivo.` : "Sin registros en el periodo.", "Valor probatorio");
    const c = inPeriod.filter((e) => e.confidence === "C").length;
    add("Hora verificada (no depende del reloj del teléfono)", !inPeriod.length ? "info" : c === 0 ? "ok" : c / inPeriod.length < 0.05 ? "warn" : "bad",
      inPeriod.length ? `${inPeriod.length - c} de ${inPeriod.length} con hora verificada (A o B).` : "Sin registros.", "Valor probatorio");
    const pend = (corr || []).filter((x) => x.state === "pending");
    add("Correcciones con respuesta del trabajador", pend.length ? "warn" : "ok",
      pend.length ? `Pendientes de respuesta: ${pend.length}.` : "Ninguna pendiente.", "Trazabilidad");
    const ir = (integ || [])[0];
    add("Integridad de la cadena de registros", ir ? (ir.ok ? "ok" : "bad") : "info",
      ir ? `Última revisión automática: ${fDT(ir.run_at)} · ${integrityText(ir.checked)} · ${ir.ok ? "sin alteraciones" : "con hallazgos, revisa con soporte"}.` : "La revisión automática diaria aún no tiene resultados.", "Valor probatorio");

    const score = checks.filter((x) => x.level !== "info");
    const pts = score.reduce((a, x) => a + (x.level === "ok" ? 1 : x.level === "warn" ? 0.5 : 0), 0) / (score.length || 1);
    const overall = pts >= 0.9 ? "ok" : pts >= 0.6 ? "warn" : "bad";
    S.lastInspection = { from, to, checks, pts, overall };
    $("i-out").innerHTML = `
      <div class="verdict ${overall === "bad" ? "bad" : "ok"} sem-${overall}" style="margin-top:12px">Resultado: <b>${Math.round(pts * 100)}%</b> · ${overall === "ok" ? "Listo para una inspección" : overall === "warn" ? "Atender los puntos en amarillo antes de una inspección" : "Riesgo: corregir los puntos en rojo"}</div>
      <table class="grid" style="margin-top:10px"><tbody>${checks.map((x) => `<tr><td><span class="pill ${LIGHT[x.level][1]}">${LIGHT[x.level][0]}</span></td>
        <td><b>${esc(x.title)}</b><div class="small">${esc(x.detail)}</div><div class="muted small">${esc(x.law)}</div></td></tr>`).join("")}</tbody></table>
      <div class="row gap" style="margin-top:12px"><button class="btn primary" id="b-insp-print">Carpeta del inspector (imprimir o PDF)</button></div>`;
    $("b-insp-print").onclick = () => inspectionFolder();
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; btn.textContent = "Hacer simulacro"; }
};
async function inspectionFolder() {
  const r = S.lastInspection; if (!r) return;
  const body = JSON.stringify(r);
  const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  await rpc("log_export", { p_kind: "inspection", p_period: `${r.from}_${r.to}`, p_sha256: digest, p_rows: r.checks.length }).catch(() => null);
  $("m-body").innerHTML = `
    <div class="cons-head"><img src="assets/pem-blanco-sin-descriptor.png" alt="PEM"><div><b>Carpeta del inspector · Registro electrónico de jornada</b><span>${esc(S.me.tenant?.name || "")} · periodo ${esc(r.from)} a ${esc(r.to)}</span></div></div>
    <div class="verdict ${r.overall === "bad" ? "bad" : "ok"}">Autoevaluación: ${Math.round(r.pts * 100)}%</div>
    <dl class="kv">
      <dt>Sistema</dt><dd>Bitácora PEM: registro electrónico de inicio y fin de jornada desde el teléfono del trabajador o la tablet de cuadrilla, con firma digital del dispositivo, hora verificada y ubicación al momento del registro.</dd>
      <dt>Fundamento</dt><dd>LFT art. 132 fr. XXXIV (DOF 1-may-2026); límites de jornada de los arts. 61 y 66, con la reducción gradual a 40 horas (46 h en 2027).</dd>
      <dt>Cómo verificar un registro</dt><dd>Desde el portal se emite la constancia individual de cualquier registro, con la huella SHA-256, la firma ECDSA del dispositivo y su encadenamiento.</dd>
      <dt>Expedientes mensuales</dt><dd>Se generan desde «Jornadas → Expediente del mes»; la huella de cada archivo queda en la bitácora de auditoría.</dd>
    </dl>
    <h3>Puntos revisados</h3>
    <table class="grid"><tbody>${r.checks.map((x) => `<tr><td>${LIGHT[x.level][0]}</td><td><b>${esc(x.title)}</b><div class="small">${esc(x.detail)}</div><div class="muted small">${esc(x.law)}</div></td></tr>`).join("")}</tbody></table>
    <p class="note">Generado ${esc(fFull(new Date()))} por ${esc(S.me.tenant_user?.display_name || "")}. Huella SHA-256 de esta revisión: <span class="mono">${digest}</span>. Autoevaluación interna; no sustituye la opinión de un abogado laboral.</p>
    <div class="row gap no-print" style="margin-top:14px"><button class="btn primary" onclick="window.print()">Imprimir o guardar PDF</button></div>`;
  $("modal").classList.remove("hidden");
}

// ---------------- Cumplimiento: simulador 2027–2030 ----------------
$("b-sim").onclick = async () => {
  try {
    const n = Number($("s-weeks").value), today = localDate();
    const thisMonday = mondayOf(today);
    const from = addDays(thisMonday, -7 * (n - 1)), to = today; // incluye la semana en curso
    const weeks = ((await rpc("weekly_summary", { p_from: from, p_to: to })) || []).filter((w) => Number(w.work_hours) > 0);
    if (!weeks.length) { $("s-out").innerHTML = `<p class="muted" style="margin-top:12px">Aún no hay semanas con registros en ese periodo.</p>`; return; }
    const partial = weeks.some((w) => w.week_start === thisMonday);
    const people = new Set(weeks.map((w) => w.worker_id)).size;
    const avg = weeks.reduce((a, w) => a + Number(w.work_hours), 0) / weeks.length;
    const sd = Number($("s-sd").value) || 0, proj = Number($("s-n").value) || people;
    const hourly = sd / 8;
    const rows = LIMITS.map((L) => {
      const over = weeks.map((w) => Math.max(0, Number(w.work_hours) - L.max));
      const beyond = weeks.map((w) => Math.max(0, Number(w.work_hours) - L.max - L.cap));
      const avgOver = over.reduce((a, x) => a + x, 0) / weeks.length;
      const avgBeyond = beyond.reduce((a, x) => a + x, 0) / weeks.length;
      const pct = weeks.filter((w) => Number(w.work_hours) > L.max).length / weeks.length;
      const cost = hourly ? avgOver * 2 * hourly * 52 * proj : null; // estimado a tarifa doble
      return { ...L, avgOver, avgBeyond, pct, cost };
    });
    const money = (x) => x == null ? "—" : x.toLocaleString("es-MX", { style: "currency", currency: "MXN", maximumFractionDigits: 0 });
    const base = rows[0].cost;
    $("s-out").innerHTML = `
      <p class="small" style="margin-top:12px">Muestra: ${weeks.length} semanas de ${people} personas · promedio ${avg.toFixed(1)} h por semana.${partial ? ` <span class="warn">Incluye la semana en curso, que aún no termina: el resultado real será mayor.</span>` : ""}${weeks.length < 4 * people ? ` <span class="muted">Con pocas semanas de datos el cálculo es solo ilustrativo.</span>` : ""}</p>
      <table class="grid"><thead><tr><th>Año</th><th class="num">Límite</th><th class="num">Semanas que lo pasan</th><th class="num">h arriba / persona / semana</th><th class="num">h arriba del tope de extra</th><th class="num">Costo anual estimado</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td><b>${r.y}</b></td><td class="num">${r.max} h</td><td class="num ${r.pct > 0.5 ? "red" : r.pct > 0 ? "amber" : ""}">${Math.round(r.pct * 100)}%</td>
        <td class="num">${r.avgOver.toFixed(1)}</td><td class="num ${r.avgBeyond > 0 ? "red" : ""}">${r.avgBeyond.toFixed(1)}</td>
        <td class="num">${money(r.cost)}${r.cost != null && base != null && r.y > 2026 ? `<div class="muted small">+${money(r.cost - base)} vs 2026</div>` : ""}</td></tr>`).join("")}
      </tbody></table>
      <p class="note">«Arriba del tope de extra» son horas que ya no podrían cubrirse como tiempo extra (tope semanal de ${LIMITS.map((l) => l.cap).join("/")} h): requieren más personal o rotación. ${hourly ? `Costo estimado a tarifa doble (${money(hourly)} por hora × 2), proyectado a ${proj} personas y 52 semanas.` : "Captura el salario diario promedio para estimar el costo."} Es un cálculo informativo; la clasificación y el pago los define RH cuando se configure el esquema de jornada (p. ej. 4x3).</p>`;
  } catch (e) { toast(e.message); }
};

// ---------------- Correcciones ----------------
const toLocalInput = (d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
// Hora capturada en la zona del inquilino → instante UTC
function fromLocalInput(v) {
  const guess = new Date(v + ":00Z");
  const shown = new Date(toLocalInput(guess) + ":00Z");
  return new Date(guess.getTime() - (shown - guess));
}
function openCorrection(workerId, row) {
  const add = !row;
  const opts = Object.entries(STATUS).filter(([k]) => k !== "FUERA" && k !== "DESCANSO_SEMANAL")
    .map(([k, v]) => `<option value="${k}" ${row?.status === k ? "selected" : ""}>${esc(v)}</option>`).join("");
  $("m-body").innerHTML = `
    <h2>${add ? "Agregar registro olvidado" : "Corregir registro"}</h2>
    <p class="muted">${esc(name(workerId, ""))}${add ? "" : ` · registro original: <b>${esc(STATUS[row.status] || row.status)}</b> el ${esc(fFull(row.occurred_at))}`}</p>
    <form id="f-corr" class="stack">
      ${add ? `<input type="hidden" id="x-action" value="add">` : `<label>Qué hacer
        <select id="x-action"><option value="replace">Cambiar la hora o la situación</option><option value="void">Anular el registro (fue un error)</option></select></label>`}
      <div id="x-new">
        <label>Situación correcta <select id="x-status">${opts}</select></label>
        <label>Fecha y hora correctas (${esc(TZ)}) <input type="datetime-local" id="x-at" required value="${row ? toLocalInput(row.occurred_at) : ""}"></label>
      </div>
      <label>Motivo (lo verá el trabajador y queda en la bitácora)<textarea id="x-reason" required minlength="5" maxlength="500" rows="3" placeholder="Ej.: olvidó registrar la entrada; el supervisor confirma que llegó a las 7:00"></textarea></label>
      <div class="row gap"><button class="btn primary" type="submit">Enviar al trabajador</button><button class="btn ghost" type="button" id="x-cancel">Cancelar</button></div>
      <p class="note">La corrección no cambia nada hasta que el trabajador la acepte en su teléfono o en la tablet. Si la rechaza, queda su inconformidad firmada.</p>
      <p class="err" id="x-err"></p>
    </form>`;
  $("modal").classList.remove("hidden");
  const sync = () => { const v = $("x-action").value === "void"; $("x-new").classList.toggle("hidden", v); $("x-at").required = !v; };
  if (!add) $("x-action").onchange = sync;
  $("x-cancel").onclick = () => $("modal").classList.add("hidden");
  $("f-corr").addEventListener("submit", async (e) => {
    e.preventDefault(); $("x-err").textContent = "";
    const action = $("x-action").value;
    try {
      await rpc("request_correction", {
        p_worker: workerId, p_action: action, p_reason: $("x-reason").value.trim(),
        p_target_event: add ? null : row.event_id,
        p_new_status: action === "void" ? null : $("x-status").value,
        p_new_occurred_at: action === "void" ? null : fromLocalInput($("x-at").value).toISOString(),
      });
      $("modal").classList.add("hidden");
      toast("Corrección enviada. El trabajador la verá al sincronizar su teléfono o la tablet.");
      refreshCorrBadge();
    } catch (err) { $("x-err").textContent = err.message; }
  });
}
$("b-add-missing").onclick = () => { const w = $("p-worker").value; if (w) openCorrection(w, null); };

async function refreshDevBadge() {
  try {
    const n = ((await rpc("problem_reports", { p_status: "open" })) || []).length;
    $("dev-badge").textContent = n; $("dev-badge").classList.toggle("hidden", !n);
  } catch { /* sin permiso */ }
}
async function refreshCorrBadge() {
  try {
    const [corr, dsp] = await Promise.all([
      rpc("correction_requests").catch(() => []),
      rpc("disputes", { p_from: new Date(Date.now() - 90 * 86400000).toISOString(), p_to: new Date().toISOString() }).catch(() => []),
    ]);
    const n = (corr || []).filter((c) => c.state === "pending").length + (dsp || []).filter((d) => !d.review_status).length;
    $("corr-badge").textContent = n; $("corr-badge").classList.toggle("hidden", !n);
  } catch { /* sin permiso */ }
}

// ---------------- Inconformidades ----------------
async function loadDisputes() {
  try {
    const rows = (await rpc("disputes", { p_from: new Date(Date.now() - 90 * 86400000).toISOString(), p_to: new Date().toISOString() })) || [];
    const about = (d) => d.target_type === "fp.jornada.close"
      ? `Cierre del día ${esc(d.work_date || "")}${d.summary ? ` · ${((d.summary.work_minutes || 0) / 60).toFixed(1)} h de jornada` : ""}`
      : d.target_type === "fp.admin.correction" ? `Rechazó una corrección${d.correction?.reason ? `: ${esc(d.correction.reason)}` : ""}`
      : esc(TYPES[d.target_type] || d.target_type);
    $("dsp-table").innerHTML = `<thead><tr><th>Fecha</th><th>Trabajador</th><th>Sobre</th><th>Lo que dijo</th><th>Respuesta de RH</th><th></th></tr></thead><tbody>` +
      (rows.map((d) => `<tr><td class="nowrap">${esc(fDT(d.at))}</td><td><b>${esc(name(d.worker_id, ""))}</b></td><td class="small">${about(d)}</td>
        <td class="small">“${esc(d.comment || "")}”</td>
        <td class="small">${d.review_status ? `<span class="pill ${d.review_status === "corrected" ? "A" : ""}">${d.review_status === "corrected" ? "Corregida" : "Respondida"}</span> ${esc(d.review_note)}<div class="muted">${esc(d.reviewed_by || "")} · ${esc(fDT(d.reviewed_at))}</div>` : `<span class="pill B">Sin responder</span>`}</td>
        <td class="nowrap">${!d.review_status && can("labor.correct") ? `<button class="btn primary sm" data-ack="${d.ack_id}" data-w="${d.worker_id}">Responder</button>` : ""}</td></tr>`).join("")
      || `<tr><td colspan="6" class="empty">Sin inconformidades en los últimos 90 días.</td></tr>`) + "</tbody>";
    $("dsp-table").querySelectorAll("button[data-ack]").forEach((b) => b.onclick = () => openDisputeReply(b.dataset.ack, b.dataset.w));
  } catch (e) { toast(e.message); }
}
function openDisputeReply(ackId, workerId) {
  $("m-body").innerHTML = `
    <h2>Responder inconformidad</h2>
    <p class="muted">${esc(name(workerId, ""))} verá esta respuesta en su teléfono, tablet o registro web.</p>
    <form id="f-dsp" class="stack">
      <label>Respuesta<textarea id="dsp-note" required minlength="5" maxlength="500" rows="4" placeholder="Ej.: Revisamos con tu supervisor; tienes razón, te enviamos una corrección para que la aceptes."></textarea></label>
      <label class="check"><input type="checkbox" id="dsp-fix"> Además, proponer una corrección ahora</label>
      <div class="row gap"><button class="btn primary" type="submit">Enviar respuesta</button><button class="btn ghost" type="button" id="dsp-cancel">Cancelar</button></div>
      <p class="note">La respuesta queda en la bitácora de auditoría y cuenta como inconformidad atendida en el simulacro STPS.</p>
      <p class="err" id="dsp-err"></p>
    </form>`;
  $("modal").classList.remove("hidden");
  $("dsp-cancel").onclick = () => $("modal").classList.add("hidden");
  $("f-dsp").addEventListener("submit", async (e) => {
    e.preventDefault(); $("dsp-err").textContent = "";
    try {
      await rpc("review_dispute", { p_ack: ackId, p_note: $("dsp-note").value.trim(), p_correction: null });
      const fix = $("dsp-fix").checked;
      $("modal").classList.add("hidden"); toast("Respuesta enviada.");
      loadDisputes(); refreshCorrBadge();
      if (fix) openCorrection(workerId, null);
    } catch (err) { $("dsp-err").textContent = err.message; }
  });
}
$("b-corr").onclick = () => loadCorrections();
$("k-filter").onchange = () => loadCorrections();
async function loadCorrections() {
  try {
    const all = (await rpc("correction_requests")) || [];
    const f = $("k-filter").value;
    const rows = f ? all.filter((c) => c.state === f) : all;
    $("corr-badge").textContent = all.filter((c) => c.state === "pending").length;
    $("corr-badge").classList.toggle("hidden", !all.some((c) => c.state === "pending"));
    $("k-table").innerHTML = `<thead><tr><th>Propuesta</th><th>Trabajador</th><th>Corrección</th><th>Motivo</th><th>Estado</th><th></th></tr></thead><tbody>` +
      (rows.map((c) => {
        const [st, cls] = CORR_STATE[c.state] || [c.state, ""];
        const orig = c.target_status ? `${STATUS[c.target_status] || c.target_status} ${fDT(c.target_occurred_at)}` : "";
        const nuevo = c.new_status ? `${STATUS[c.new_status] || c.new_status} ${fDT(c.new_occurred_at)}` : "";
        const what = c.action === "void" ? `Anular: ${orig}` : c.action === "add" ? `Agregar: ${nuevo}` : `${orig} → ${nuevo}`;
        return `<tr><td>${esc(fDT(c.requested_at))}<div class="muted small">${esc(c.requested_by || "")}</div></td>
          <td><b>${esc(name(c.worker_id, ""))}</b></td><td>${esc(what)}</td><td class="small">${esc(c.reason)}</td>
          <td><span class="pill ${cls}">${esc(st)}</span>${c.responded_at ? `<div class="muted small">${esc(fDT(c.responded_at))}</div>` : ""}
            ${c.response_comment ? `<div class="small">“${esc(c.response_comment)}”</div>` : ""}</td>
          <td class="nowrap">${c.state === "pending" && can("labor.correct") ? `<button class="btn ghost sm" data-cancel="${c.id}">Cancelar</button>` : ""}
            ${c.correction_event_id ? `<button class="btn ghost sm" data-proof="${c.correction_event_id}">Constancia</button>` : ""}</td></tr>`;
      }).join("") || `<tr><td colspan="6" class="empty">Sin correcciones.</td></tr>`) + "</tbody>";
    $("k-table").querySelectorAll("button[data-cancel]").forEach((b) => b.onclick = async () => {
      if (!confirm("¿Cancelar esta propuesta? Queda registrado en la bitácora.")) return;
      try { await rpc("cancel_correction", { p_id: b.dataset.cancel }); toast("Propuesta cancelada."); loadCorrections(); }
      catch (e) { toast(e.message); }
    });
    $("k-table").querySelectorAll("button[data-proof]").forEach((b) => b.onclick = () => openProof(b.dataset.proof));
  } catch (e) { toast(e.message); }
}

// ---------------- Accesos al portal ----------------
const ROLE_NAME = { tenant_admin: "Administrador", hr_director: "Recursos Humanos", ops_director: "Director de Operaciones",
  regional_manager: "Gerente regional", field_supervisor: "Supervisor de campo", auditor: "Auditor interno",
  client_auditor: "Auditor del cliente", legal: "Legal", employee: "Empleado" };
async function callUsers(body) {
  const { data, error } = await sb.functions.invoke("portal-users", { body });
  if (error) {
    let code = ""; try { code = (await error.context.json()).error; } catch { /* sin detalle */ }
    throw new Error({ email_exists: "Ese correo ya tiene acceso.", forbidden: "No tienes permiso para administrar accesos.",
      mfa_required: "Vuelve a entrar con tu verificación en dos pasos.", cannot_disable_self: "No puedes darte de baja a ti mismo.",
      invalid_email: "Correo inválido.", invalid_name: "Escribe el nombre completo." }[code] || "No se pudo completar: " + (code || error.message));
  }
  return data;
}
function showTempPassword(email, pass) {
  $("m-body").innerHTML = `
    <h2>Contraseña temporal</h2>
    <dl class="kv"><dt>Usuario</dt><dd>${esc(email)}</dd><dt>Contraseña temporal</dt><dd class="mono big">${esc(pass)}</dd>
    <dt>Portal</dt><dd>${esc(location.origin + location.pathname)}</dd></dl>
    <div class="verdict ok">Cópiala ahora: no se vuelve a mostrar. Al entrar, el usuario debe cambiarla y activar su verificación en dos pasos.</div>
    <div class="row gap" style="margin-top:12px"><button class="btn primary" id="b-copy">Copiar</button></div>`;
  $("modal").classList.remove("hidden");
  $("b-copy").onclick = () => navigator.clipboard.writeText(pass).then(() => toast("Copiada."));
}
async function loadUsers() {
  try {
    const rows = (await rpc("portal_users")) || [];
    $("u-table").innerHTML = `<thead><tr><th>Nombre</th><th>Rol</th><th>Dos pasos</th><th>Último acceso</th><th>Estado</th><th></th></tr></thead><tbody>` +
      rows.map((u) => `<tr>
        <td><b>${esc(u.display_name)}</b><div class="muted small">${esc(u.email || "")}</div></td>
        <td>${esc((u.roles || []).map((r) => ROLE_NAME[r.code] || r.name).join(", ") || "—")}</td>
        <td>${u.mfa ? `<span class="pill A">Activa</span>` : `<span class="pill B">Pendiente</span>`}</td>
        <td>${esc(u.last_sign_in_at ? fDT(u.last_sign_in_at) : "Nunca")}</td>
        <td>${u.status === "active" ? `<span class="pill A">Activo</span>` : `<span class="pill C">Baja</span>`}</td>
        <td class="nowrap">${u.status === "active" && u.tenant_user_id !== S.me.tenant_user?.id ? `<button class="btn ghost sm" data-reset="${u.tenant_user_id}" data-mail="${esc(u.email)}">Nueva contraseña</button>
          <button class="btn danger sm" data-off="${u.tenant_user_id}">Dar de baja</button>` : ""}</td></tr>`).join("") + "</tbody>";
    $("u-table").querySelectorAll("button[data-reset]").forEach((b) => b.onclick = async () => {
      if (!confirm("¿Generar una contraseña temporal nueva para este usuario?")) return;
      try { const r = await callUsers({ action: "reset", tenant_user_id: b.dataset.reset }); showTempPassword(b.dataset.mail, r.temp_password); }
      catch (e) { toast(e.message); }
    });
    $("u-table").querySelectorAll("button[data-off]").forEach((b) => b.onclick = async () => {
      if (!confirm("¿Dar de baja este acceso? Ya no podrá entrar al portal. Queda en la bitácora.")) return;
      try { await callUsers({ action: "disable", tenant_user_id: b.dataset.off }); toast("Acceso dado de baja."); loadUsers(); }
      catch (e) { toast(e.message); }
    });
  } catch (e) { toast(e.message); }
}
$("f-user").addEventListener("submit", async (e) => {
  e.preventDefault(); $("u-err").textContent = "";
  const btn = e.submitter; if (btn) btn.disabled = true;
  try {
    const email = $("u-email").value.trim();
    const r = await callUsers({ action: "create", email, display_name: $("u-name").value.trim(), role: $("u-role").value });
    $("f-user").reset(); loadUsers(); showTempPassword(email, r.temp_password);
  } catch (err) { $("u-err").textContent = err.message; }
  finally { if (btn) btn.disabled = false; }
});

// Primer acceso con contraseña temporal: obliga a cambiarla.
async function mustChangePassword() {
  const { data: { user } } = await sb.auth.getUser();
  if (!user?.user_metadata?.must_change_password) return;
  $("m-body").innerHTML = `
    <h2>Crea tu contraseña</h2>
    <p class="muted">Entraste con una contraseña temporal. Crea una propia para continuar (mínimo 10 caracteres).</p>
    <form id="f-pass" class="stack">
      <label>Nueva contraseña<input type="password" id="np1" minlength="10" required autocomplete="new-password"></label>
      <label>Repítela<input type="password" id="np2" minlength="10" required autocomplete="new-password"></label>
      <button class="btn primary" type="submit">Guardar</button><p class="err" id="np-err"></p>
    </form>`;
  $("m-close").classList.add("hidden"); $("modal").dataset.locked = "1"; $("modal").classList.remove("hidden");
  $("f-pass").addEventListener("submit", async (e) => {
    e.preventDefault();
    if ($("np1").value !== $("np2").value) { $("np-err").textContent = "No coinciden."; return; }
    const { error } = await sb.auth.updateUser({ password: $("np1").value, data: { must_change_password: false } });
    if (error) { $("np-err").textContent = /different|same/i.test(error.message) ? "Debe ser distinta de la temporal." : error.message; return; }
    delete $("modal").dataset.locked; $("m-close").classList.remove("hidden"); $("modal").classList.add("hidden");
    toast("Contraseña actualizada.");
  });
}

sb.auth.onAuthStateChange((ev) => { if (ev === "SIGNED_OUT") show("v-login"); });
route();
})();
