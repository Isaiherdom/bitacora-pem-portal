// Bitácora PEM · Portal de RH (Tracium)
// Aplicación estática: toda la seguridad vive en Supabase (RLS, permisos por rol y
// verificación en dos pasos obligatoria). Este archivo solo presenta datos.
(() => {
"use strict";
const CFG = window.TRACIUM;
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
  "fp.jornada.status": "Cambio de situación", "fp.jornada.close": "Cierre de jornada",
  "fp.jornada.ack": "Respuesta al cierre", "fp.ops.note": "Nota", "fp.admin.consent": "Aviso aceptado",
  "fp.admin.agreement": "Acuerdo de registro electrónico", "fp.emergency.declare": "Emergencia declarada",
  "fp.emergency.close": "Emergencia cerrada", "fp.ops.handover": "Entrega de turno", "fp.safety.observation": "Observación de seguridad",
};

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
    tab("vivo");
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
  if (t === "vivo") { loadLive(); S.liveTimer = setInterval(loadLive, 60000); }
  if (t === "jornadas") loadWeek();
  if (t === "persona") loadPerson();
  if (t === "personal") loadPeople();
  if (t === "equipos") loadDevices();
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
    $("vivo-upd").textContent = "Actualizado " + fT(new Date()) + " · se actualiza cada minuto";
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
    rows.sort((a, b) => new Date(b.occurred_at) - new Date(a.occurred_at));
    $("p-table").innerHTML = `<thead><tr><th>Fecha y hora</th><th>Registro</th><th>Detalle</th><th>Hora</th><th>Recibido</th><th></th></tr></thead><tbody>` +
      (rows.map((r) => `<tr class="click" data-e="${r.event_id}">
        <td>${esc(fDT(r.occurred_at))}</td>
        <td>${r.status ? `<span class="dot" style="background:var(--${statusColor(r.status)})"></span>` : ""}${esc(TYPES[r.type_code] || r.type_code)}</td>
        <td>${esc(detail(r))}</td>
        <td><span class="pill ${r.confidence}" title="${esc(CONF[r.confidence])}">${r.confidence}</span></td>
        <td class="muted small">${esc(fDT(r.received_at))}</td>
        <td><button class="btn ghost sm">Constancia</button></td></tr>`).join("") || `<tr><td colspan="6" class="empty">Sin registros en el periodo.</td></tr>`) + "</tbody>";
    $("p-table").querySelectorAll("tr.click").forEach((r) => r.onclick = () => openProof(r.dataset.e));
  } catch (e) { toast(e.message); }
}
function detail(r) {
  const p = r.payload || {};
  if (r.type_code === "fp.jornada.status") return (p.reason === "fin_de_jornada" ? "Fin de jornada → " : "") + (STATUS[p.status] || p.status || "");
  if (r.type_code === "fp.jornada.close") { const s = p.summary || {}; return `Jornada ${p.work_date || ""}: ${h(s.work_minutes || 0)} h de jornada, ${h(s.rest_minutes || 0)} h de descanso`; }
  if (r.type_code === "fp.jornada.ack") return p.response === "dispute" ? `Inconformidad: ${p.comment || "(sin comentario)"}` : "De acuerdo";
  if (r.type_code === "fp.ops.note") return p.text || "";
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
        <dt>Ubicación al registrar</dt><dd>${ev.lat != null ? `${ev.lat.toFixed(5)}, ${ev.lon.toFixed(5)} (±${Math.round(ev.accuracy_m || 0)} m)` : "No se tomó ubicación"}</dd>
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
$("m-close").onclick = () => $("modal").classList.add("hidden");
$("modal").onclick = (e) => { if (e.target.id === "modal") $("modal").classList.add("hidden"); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("modal").classList.add("hidden"); });

// ---------------- Personal ----------------
const TYPE = { field: "Campo", office: "Oficina" };
function loadPeople() {
  const crew = (id) => S.org.crews.find((c) => c.id === id)?.name || "—";
  const rows = [...S.workers].sort((a, b) => a.employee_number.localeCompare(b.employee_number));
  $("w-table").innerHTML = `<thead><tr><th>Número</th><th>Nombre</th><th>Tipo</th><th>Cuadrilla</th><th>Estado</th><th></th></tr></thead><tbody>` +
    (rows.map((w) => `<tr>
      <td>${esc(w.employee_number)}</td><td><b>${esc(S.names[w.id] || "—")}</b></td>
      <td>${esc(TYPE[w.worker_type] || w.worker_type)}</td><td>${esc(crew(w.crew_id))}</td>
      <td>${w.status === "active" ? `<span class="pill A">Activo</span>` : `<span class="pill C">${esc(w.status)}</span>`}</td>
      <td><button class="btn ghost sm" data-pin="${w.id}">Cambiar PIN</button></td></tr>`).join("") ||
      `<tr><td colspan="6" class="empty">Aún no hay trabajadores.</td></tr>`) + "</tbody>";
  $("w-table").querySelectorAll("button[data-pin]").forEach((b) => b.onclick = async () => {
    const pin = prompt("Nuevo PIN de 6 dígitos para la tablet de cuadrilla:");
    if (pin === null) return;
    if (!/^\d{6}$/.test(pin)) { toast("El PIN debe tener 6 dígitos."); return; }
    try { await rpc("set_worker_pin", { p_worker: b.dataset.pin, p_pin: pin }); toast("PIN actualizado. La tablet lo recibe al sincronizar."); }
    catch (e) { toast(e.message); }
  });
}
$("f-worker").addEventListener("submit", async (e) => {
  e.preventDefault(); $("w-err").textContent = "";
  try {
    await rpc("create_worker_full", {
      p_employee_number: $("w-num").value.trim(), p_full_name: $("w-name").value.trim(),
      p_worker_type: $("w-type").value, p_pin: $("w-pin").value.trim(), p_crew: $("w-crew").value || null,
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
      $("c-exp").textContent = s ? `Captúralo en la app. Vence en ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}.` : "Código vencido. Genera otro.";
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
async function loadDevices() {
  loadUsage();
  try {
    const rows = (await rpc("devices")) || [];
    const owner = (await rpc("live_status")).reduce((m, r) => (r.device_id && (m[r.device_id] = name(r.worker_id, r.employee_number)), m), {});
    $("d-table").innerHTML = `<thead><tr><th>Equipo</th><th>Usado por</th><th>Estado</th><th>Registros</th><th>Último envío</th><th></th></tr></thead><tbody>` +
      (rows.map((d) => `<tr>
        <td><b>${esc(d.model || d.platform || "Equipo")}</b><div class="muted small">${d.mode === "kiosk" ? "Tablet de cuadrilla" : "Teléfono personal"} · alta ${esc(fDT(d.enrolled_at))}</div></td>
        <td>${esc(owner[d.id] || "—")}</td>
        <td>${d.status === "active" ? `<span class="pill A">Activo</span>` : `<span class="pill C">${esc(d.status === "revoked" ? "Dado de baja" : d.status)}</span>`}</td>
        <td class="num">${esc(d.last_seq ?? 0)}</td><td>${esc(ago(d.last_received_at))}</td>
        <td>${d.status === "active" ? `<button class="btn danger sm" data-d="${d.id}">Dar de baja</button>` : ""}</td></tr>`).join("") ||
        `<tr><td colspan="6" class="empty">Sin dispositivos registrados.</td></tr>`) + "</tbody>";
    $("d-table").querySelectorAll("button[data-d]").forEach((b) => b.onclick = async () => {
      const reason = prompt("Motivo de la baja (queda en la bitácora). Ej.: teléfono extraviado, cambio de equipo:");
      if (!reason || !reason.trim()) return;
      try { await rpc("revoke_device", { p_device: b.dataset.d, p_reason: reason.trim() }); toast("Dispositivo dado de baja."); loadDevices(); }
      catch (e) { toast(e.message); }
    });
  } catch (e) { toast(e.message); }
}

sb.auth.onAuthStateChange((ev) => { if (ev === "SIGNED_OUT") show("v-login"); });
route();
})();
