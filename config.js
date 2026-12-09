// Configuración pública del portal. La llave "publishable" es pública por diseño:
// sin sesión válida y verificación en dos pasos no da acceso a ningún dato.
window.BITACORA = {
  url: "https://anfsktczoycjpalgwgec.supabase.co",
  key: "sb_publishable_nPUTpNIpl309I8HYkZCI5A_HUtPGcBj",
  brand: { name: "Bitácora PEM", tz: "America/Mexico_City" },
  weeklyLimit: 48,
  // Alertas que solo ve RH en el portal (no califican las horas; solo llaman la atención).
  dailyNotice: 8,   // ámbar: jornada del día sobre la jornada ordinaria diurna (art. 61 LFT)
  dailyAlert: 12,   // rojo: jornada del día sobre 12 h
};
