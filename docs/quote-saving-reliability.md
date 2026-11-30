# Guardado de cotizaciones: corrección del 30/11/2026

Base revisada: `main` en `2ace2a3`. La copia de trabajo se sincronizó mediante avance directo, conservando los 14 commits posteriores al resumen anterior. No había cambios locales pendientes antes de esta reparación.

## Problema demostrado

Una imagen pendiente podía detener `buildPdfHtml()` antes del POST de guardado. El botón permanecía deshabilitado y una promesa pendiente en la caché afectaba intentos posteriores. Además, una respuesta HTML con estado 200 podía interpretarse como un guardado satisfactorio con datos vacíos.

Las imágenes implicadas son los logotipos y las fotos opcionales de montaje blanco y negro. Las fotos originales son JPEG de aproximadamente 882 y 562 KiB; el logotipo del PDF es PNG de aproximadamente 39 KiB. No se demostró que su peso causara el incidente: el defecto confirmado era la espera sin un límite de la aplicación.

## Cambios

- Reutilizar primero la imagen ya cargada en el navegador: no descargarla otra vez para preparar el PDF.
- Incorporarla como PNG dentro del documento generado. Limitar el lado mayor a 1280 píxeles, manteniendo proporción, sin ampliar imágenes pequeñas; el logo de 742 × 386 conserva sus dimensiones. Los archivos originales y las imágenes de la página no se reemplazan.
- PNG no garantiza menor peso que JPEG. El límite de dimensiones evita incrustar fotografías innecesariamente grandes; se comprueba el PDF con la página de montaje incluida.
- Espera máxima de ocho segundos para una descarga/conversión pendiente. Si falla, conservar la cotización abierta, mostrar un error y permitir guardar nuevamente.
- Eliminar entradas fallidas de la caché y compartir una sola descarga entre precarga y guardado.
- No preparar ni descargar imágenes de páginas excluidas del PDF.
- Rechazar respuestas HTTP con JSON inválido y confirmaciones de guardado incompletas.
- Acotar las solicitudes API a 90 segundos; el guardado de lotes admite 180 segundos. Conservar la cancelación del llamante y liberar temporizadores.
- No repetir automáticamente operaciones que guardan datos. Si vence una solicitud, pedir comprobar Historial antes de repetirla, porque el servidor puede haberla registrado.
- Mantener los controles de duplicados, el guardado de base de datos, los PDF, las cuentas y los demás módulos.

## Validación

`test/quote-save-reliability.test.cjs` cubre PNG sin nueva descarga, proporciones, recuperación de imágenes pendientes, precarga concurrente, respuesta HTTP inválida, timeout sin duplicar mutaciones y cancelación.

La prueba con plataforma completa y Chromium utiliza cuentas y cotizaciones sintéticas en una carpeta temporal. Verifica creación, actualización, rechazo de duplicados, PDF descargable, integridad de respaldos, recuperación del bloqueo y un solo guardado tras el reintento. También comprueba la página de montaje con todas sus imágenes PNG.

Los resultados finales y el estado de publicación se registran en el resumen de sesión entregado al usuario. Un push a `main` solicita la publicación automática configurada en Render; no prueba por sí solo que el despliegue haya finalizado.

Validación final local: 1384 pruebas generales, 1383 aprobadas y una omisión opcional; cero fallos. Luxury Travel: seis pruebas aprobadas. En Chromium, una imagen detenida liberó Guardar después del error y un único reintento guardó una sola cotización. El PDF con montaje incluyó cinco imágenes PNG, se guardó con HTTP 201 y su HTML fue de aproximadamente 5.9 MB; antes de limitar las dimensiones, esa conversión producía aproximadamente 14.1 MB.

## Límites

La auditoría no identificó la causa exacta del incidente en producción. El código corrige el defecto reproducido. Para certificar la publicación hay que comprobar el commit activo, disponibilidad, logs y un guardado de prueba acordado en la web. No afirmar que esa verificación está hecha si la conexión a Render o al sitio permanece bloqueada.
