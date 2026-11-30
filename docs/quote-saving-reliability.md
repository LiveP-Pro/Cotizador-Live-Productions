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

## Segunda corrección: la copia local no bloquea el guardado web

La ruta anterior mantenía deshabilitado Guardar hasta terminar también la copia del PDF y del editable JSON a la computadora. Esa fase esperaba permisos, almacenamiento del navegador, descarga y escritura sin límite. Se reprodujo con la función real: la API confirmaba el guardado, pero una copia local pendiente impedía liberar el botón y refrescar Historial.

- Guardar muestra «Guardando…» únicamente durante la preparación y confirmación web. Al recibir una confirmación válida conserva las acciones del registro, actualiza Historial sin cargar otra cotización y libera el botón.
- La copia automática ocurre después, solo en una carpeta que ya tenga permiso. La selección o autorización de carpeta se inicia mediante «Guardar en computadora». Su fallo no cambia el resultado del guardado web.
- Cada copia dispone de 30 segundos. Aborta la descarga, solicita abortar las escrituras abiertas y comprueba su vigencia tras cada espera. Informa por separado que la cotización está guardada en la web y que la copia local está pendiente o incompleta. Si solo se confirmó el PDF, no anuncia que el JSON se guardó.
- «Guardar en computadora» reintenta la descarga/copia del registro guardado, sin repetir POST ni PUT. Una copia cuyo cierre de archivo sigue pendiente mantiene la exclusión de ese archivo hasta que termine; el navegador no garantiza cancelar un cierre ya iniciado. No se anuncia una copia completa al vencer el plazo.
- Se captura una versión coherente de los datos, el nombre y el HTML antes de esperar las imágenes. El ID de edición se conserva durante la operación. Un primer guardado exitoso permite actualizar ese mismo registro; doble clic y repetición sin cambios no generan otro guardado.
- Las respuestas antiguas no sustituyen el formulario de otra cotización ni los mensajes de una operación nueva. Las ediciones posteriores a la versión enviada permanecen visibles y se avisa que siguen pendientes de guardar.
- Los lotes también liberan sus controles tras la confirmación web y conservan su estado guardado aunque falle una copia local.

`test/quote-local-copy-reliability.test.cjs` ejecuta las funciones reales con límites de navegador, red y disco simulados. Cubre 26 casos de esperas detenidas, resultados tardíos, reintento, edición, duplicación, respuesta web inválida, copia parcial y lotes. Junto a los siete casos anteriores de imágenes/API, pasan 33 pruebas dirigidas.

Validación de la versión final: 1410 pruebas generales, 1409 aprobadas y una omisión opcional, cero fallos. Luxury Travel: 51 aprobadas. Las pruebas y datos de integración usan exclusivamente un servidor local y cuentas sintéticas; no se crean ni modifican cotizaciones de clientes para validar este cambio.

En el navegador del entorno aislado se confirmó un guardado, la aparición del registro en Historial y el botón Guardar habilitado con el mensaje de copia local pendiente. La integración con el servidor real verificó creación HTTP 201, actualización HTTP 200 con el mismo ID y un solo registro, descarga del PDF HTTP 200 y rechazo de duplicado HTTP 409. Se extrajo el texto del PDF actualizado y se verificaron la nueva descripción y el total.
