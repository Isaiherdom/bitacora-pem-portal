# Bitácora PEM · Portal de RH

Aplicación web estática (HTML + JS) que lee de Supabase. Toda la seguridad está en la base de datos:
sin usuario ligado a la empresa **y** sin verificación en dos pasos (aal2) no se ve ningún dato.

## Qué hace
- **En vivo:** situación actual de cada trabajador, último envío y ubicación del registro.
- **Jornadas:** horas por día y semana; descarga a Excel (resumen, detalle diario y notas).
- **Por persona:** registros firmados; cada uno abre una **constancia** que se verifica en el navegador
  (huella SHA-256, firma ECDSA del dispositivo y cadena) y se imprime o guarda como PDF.
- **Dispositivos:** códigos de registro (10 min) y baja de equipos con motivo.

## Publicación (GitHub Pages)
Se publica desde un repositorio **público aparte** (`bitacora-pem-portal`) con el contenido de esta carpeta.
La llave de `config.js` es la *publishable*: es pública por diseño.

## Pendiente (depende de RH)
- Clasificación de horas extra y tratamiento del traslado y del descanso en sitio.
