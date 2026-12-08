# Aplicaciones de escritorio offline

Dos aplicaciones instalables con interfaz, servidor local y runtime incluidos:

| Aplicación | Módulos | Instaladores |
| --- | --- | --- |
| Equipo Live Productions | Requerimiento y Contabilidad de Equipo | Mac Intel / Apple Silicon: DMG + ZIP; Windows x64: EXE NSIS completo |
| Luxury Travel | Operación Luxury | Mac Intel / Apple Silicon: DMG + ZIP; Windows x64: EXE NSIS completo |

El funcionamiento no requiere internet, Node.js, Chrome ni Tesseract instalados por separado. Los PDF se generan con el Chromium incluido. Equipo incluye PDFJS, Canvas, Tesseract WebAssembly y sus modelos español e inglés para leer documentos escaneados; el OCR conserva la revisión obligatoria y las advertencias de confianza.

## Instalar e importar los datos

Mac requiere macOS 13 o posterior. En Apple → Acerca de esta Mac, elija `arm64` si aparece un chip Apple (M1, M2, M3 u otro Apple Silicon) y `x64` si aparece Intel. Abra el DMG y copie la aplicación a Aplicaciones, o descomprima el ZIP de la misma arquitectura.

Windows requiere Windows 10 o posterior x64. Ejecute el EXE y siga el asistente. El instalador completo NSIS se instala para el usuario actual sin exigir permisos de administrador y contiene toda la aplicación.

Los instaladores públicos no contienen cuentas, bases operativas, inventarios privados ni datos de producción. Al abrir por primera vez, importe el archivo privado `.liveequipo` o `.liveluxury` entregado para esa aplicación. La aplicación comprueba su producto, versión, rutas y hashes antes de usarlo; no carga automáticamente archivos históricos. Los datos se guardan en la carpeta de datos del usuario del sistema operativo, fuera de la instalación. La aplicación abre directamente: no solicita usuarios ni contraseñas. El acceso al motor local utiliza un token interno temporal que no se muestra ni se pide al usuario.

Cada computadora conserva sus propios cambios. No hay sincronización con la web ni entre computadoras. El menú de respaldo permite guardar una copia local para conservarla o trasladarla. Las actualizaciones del mismo producto mantienen su carpeta de datos; la desinstalación también la conserva. Esta entrega no instala actualizaciones automáticamente.

Los archivos `.liveequipo` y `.liveluxury` contienen datos privados. Su formato JSON usa Base64 y SHA256 para representación y verificación; **no es cifrado**. Consérvelos y entréguelos mediante un canal privado. Nunca se deben adjuntar a GitHub, Actions, una release pública ni al repositorio. El esquema es `{kind: "live-offline-data", version: 1, product, exportedAt, files: [{path, data, sha256}]}`; no incluye usuarios, contraseñas, secretos de producción ni sesiones.

## Compilar

Requisitos del desarrollador: Node.js 24, acceso a npm/GitHub para descargar herramientas y el sistema operativo y arquitectura de destino. Las versiones de herramientas y dependencias quedan fijadas en `package.json` y `package-lock.json`. La conexión solo se necesita al preparar la compilación y descargar el instalador, no durante el funcionamiento.

Desde `desktop`:

```sh
npm ci
npm test
npm run stage
npm run smoke -- --product equipo --stage-dir .stage/equipo
npm run smoke -- --product luxury --stage-dir .stage/luxury
npm run smoke:main -- --product equipo --stage-dir .stage/equipo
npm run smoke:main -- --product luxury --stage-dir .stage/luxury
npm run build -- --product equipo --platform mac --arch x64
npm run build -- --product luxury --platform mac --arch arm64
npm run build -- --product equipo --platform win --arch x64
npm run build -- --product luxury --platform win --arch x64
```

Compile cada variante en su sistema y arquitectura nativos. La matriz de GitHub Actions utiliza Mac Intel, Apple Silicon y Windows x64. No copie `node_modules` entre sistemas: Canvas incluye un módulo nativo. Para abrir en desarrollo: `npm run start:equipo` o `npm run start:luxury`. Si Electron aún no está disponible, `node node_modules/electron/install.js` descarga el runtime durante la preparación.

El staging está en `.stage/{producto}`. Instala únicamente dependencias de producción mediante `npm ci --omit=dev --ignore-scripts` y reutiliza esa instalación mientras coincidan lock, plataforma y arquitectura. Los instaladores y sus hashes se generan en `dist/{producto}/{plataforma}-{arquitectura}`. `--dir` genera una aplicación sin instalador; `--stage-only` prepara el staging completo.

`scripts/stage.cjs` mantiene listas explícitas de interfaz, backend y runtime. Las adaptaciones se aplican sobre copias mediante `frontend.cjs` y `backend.cjs`; las fuentes web originales no se modifican. No se copian carpetas de datos, bases, `.env` ni inventarios iniciales. `assets-manifest.json` expone únicamente archivos de interfaz. Backend y dependencias se extraen a `app.asar.unpacked` para ejecutar Node, SQLite, módulos nativos y WebAssembly de forma local. El backend escucha solo en loopback y no se publica en la red.

`product.json` registra producto, versión, modo `offline`, origen local, SHA del código y hash del contenido. El lock de dependencias participa en ese hash. En CI se usa `GITHUB_SHA`; en un snapshot sin Git, establezca `DESKTOP_SOURCE_COMMIT` o `--source-commit <sha>`. Cada compilación genera `SHA256SUMS.txt` y `build-info.json` con tamaños, hashes y estado de firma.

## CI y distribución

El workflow genera seis variantes: dos productos por tres plataformas/arquitecturas. Usa datos sintéticos para pruebas, incluidas lectura OCR real, apertura directa sin acceso de usuario, arranque del servidor local y generación de PDF con Chromium. Nunca recibe las copias privadas de producción. `smoke` comprueba la interfaz con una API sintética; `smoke:main` ejecuta la aplicación con su backend real y almacenamiento temporal.

La publicación depende de completar pruebas y compilaciones en todas las variantes. Comprueba nuevamente sus SHA256, modo offline, versión y SHA de origen. Los cambios en `desktop/**` o el workflow enviados a `main` generan artefactos y, cuando todos los controles pasan, publican la versión. Pull requests y ejecuciones manuales solo generan artefactos.

La primera publicación crea `desktop-v1.0.0` sobre el SHA comprobado; también admite etiquetas coincidentes con la versión del paquete. Solo el trabajo de publicación recibe `contents: write`. Primero consulta la referencia Git de la etiqueta; una referencia inexistente es normal. Una etiqueta apuntando a otro commit bloquea la publicación. Una release del mismo commit se conserva sin sobrescribirla. Para nuevas versiones, actualice `package.json` y el lock.

Los enlaces heredan la visibilidad del repositorio. No cambie esa visibilidad para distribuir archivos sin una decisión expresa del propietario.

## Firma

Mac utiliza firma ad-hoc sin notarización de Apple; Windows no tiene un certificado de firma comercial. La firma ad-hoc permite ejecutar el binario Apple Silicon, pero no acredita la identidad del editor. Gatekeeper o SmartScreen pueden pedir confirmación o bloquear la apertura según la política del equipo. No se desactivan protecciones automáticamente.

Una entrega con identidad verificada requiere Developer ID y credenciales de notarización de Apple, y certificado o servicio de firma para Windows. Esas credenciales se guardarían como secretos de CI, nunca dentro de la aplicación. El ZIP y el DMG contienen la misma app y el mismo estado de firma.
