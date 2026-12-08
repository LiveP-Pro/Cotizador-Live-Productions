# Aplicaciones de escritorio

Dos aplicaciones Electron con interfaz incluida y datos conectados al servidor:

| Aplicación | Módulos | Instaladores |
| --- | --- | --- |
| Live Productions Equipo | Requerimiento y Contabilidad de Equipo | Mac Intel / Apple Silicon: DMG + ZIP; Windows x64: EXE NSIS completo |
| Luxury Travel | Operación Luxury | Mac Intel / Apple Silicon: DMG + ZIP; Windows x64: EXE NSIS completo |

Se requiere internet y una cuenta existente en `https://liveproductionsgt.com`. La aplicación no incluye un servidor, credenciales, bases de datos ni inventarios privados. Los permisos se comprueban en el servidor. No es una PWA y el usuario no necesita instalar Node.js.

## Compilar

Requisitos del desarrollador: Node.js 24, acceso a npm/GitHub para descargar las herramientas y el sistema operativo de destino. Electron, electron-builder y pngjs están fijados en `package.json` y `package-lock.json`.

Desde `desktop`:

```sh
npm ci
npm test
npm run stage
npm run smoke -- --product equipo --stage-dir .stage/equipo
npm run build -- --product equipo --platform mac --arch x64
npm run build -- --product luxury --platform mac --arch arm64
npm run build -- --product equipo --platform win --arch x64
npm run build -- --product luxury --platform win --arch x64
```

Compile Mac en macOS y Windows en Windows. La matriz de GitHub Actions utiliza runners nativos para Intel, Apple Silicon y Windows. No copie `node_modules` entre sistemas. Para abrir en desarrollo: `npm run start:equipo` o `npm run start:luxury`. El comando `node node_modules/electron/install.js` descarga el runtime cuando aún no está disponible. La prueba visual usa respuestas sintéticas y no modifica datos del servidor; sus capturas quedan en `.smoke`.

El staging se genera en `.stage/{producto}`. Los instaladores y su información de verificación se guardan en `dist/{producto}/{plataforma}-{arquitectura}`. `--dir` prepara una aplicación sin instalador; `--stage-only` únicamente genera los archivos de la aplicación.

`scripts/stage.cjs` mantiene listas explícitas de archivos públicos y de runtime. Incluye el catálogo público que usa la interfaz actual; no recorre carpetas de datos. `assets-manifest.json` asigna rutas web a archivos concretos de `resources/ui` dentro de `app.asar`. Los cambios para escritorio se aplican sobre copias mediante `frontend.cjs`; la web original no se modifica.

`product.json` registra producto, versión, origen autorizado, ruta inicial, SHA de origen y hash del contenido empaquetado. En CI el SHA procede de `GITHUB_SHA`. Al compilar desde un snapshot sin Git, establezca `DESKTOP_SOURCE_COMMIT` o pase `--source-commit <sha>`; la copia inicial usa como respaldo local el SHA completo del snapshot declarado en `package.json`. El hash del contenido también identifica las adaptaciones locales de escritorio. Cada compilación produce `SHA256SUMS.txt` y `build-info.json` con tamaños y hashes de los instaladores.

## CI y distribución

`.github/workflows/desktop-apps.yml` ejecuta pruebas y genera seis variantes: dos productos por tres plataformas/arquitecturas. Los cambios en `desktop/**` o en el workflow, enviados a `main`, generan artefactos de Actions y publican la versión después de completar todas las comprobaciones. Los pull requests y las ejecuciones manuales solo generan artefactos.

La primera publicación crea `desktop-v1.0.0` sobre el SHA comprobado de `main`; también admite una etiqueta enviada explícitamente y coincidente con la versión del paquete. Solo el trabajo de publicación recibe permiso `contents: write`; los trabajos de compilación tienen acceso de lectura. La publicación comprueba nuevamente los SHA256, las seis variantes y sus SHA de origen. Una etiqueta existente en otro commit bloquea la publicación; una release existente del mismo commit se conserva sin sobrescribir sus archivos. Para una versión posterior, cambie la versión del paquete.

Los enlaces a la release heredan la visibilidad del repositorio. No cambie la visibilidad del repositorio para distribuir archivos sin una decisión expresa del propietario.

## Firma e instalación

La configuración inicial genera Mac con firma ad-hoc, sin notarización de Apple, y Windows sin certificado de firma. Esa firma ad-hoc permite ejecutar el binario de Apple Silicon, pero no acredita la identidad del editor. Gatekeeper o SmartScreen pueden pedir una confirmación o bloquear la apertura según la política del equipo. No se desactivan las protecciones del sistema automáticamente.

Para una entrega con identidad verificada se necesita un certificado Developer ID y credenciales de notarización de Apple, y un certificado o servicio de firma de Windows. La configuración de firma deberá actualizarse y sus credenciales guardarse como secretos de CI; nunca se incluyen en los archivos de la aplicación.

Mac requiere macOS 13 o posterior. En el menú Apple → Acerca de esta Mac, elija `arm64` si aparece un chip Apple (M1, M2, M3 u otro Apple Silicon) y `x64` si aparece Intel. Abra el DMG y copie la aplicación en Aplicaciones, o descomprima el ZIP correspondiente a su procesador. El ZIP contiene la misma aplicación; no cambia su estado de firma.

Windows requiere Windows 10 o posterior x64. Ejecute el EXE y siga el asistente; el instalador completo NSIS incluye toda la aplicación y se instala para el usuario actual sin exigir permisos de administrador. La descarga de instalación no obtiene la interfaz desde la web, pero el funcionamiento sí necesita internet para autenticar y acceder a los datos compartidos.

Cada producto usa una identidad de aplicación distinta. Inicie sesión con su cuenta habitual al abrirlo. La desinstalación conserva los datos locales de la aplicación y no elimina datos del servidor. Para actualizar, instale una versión posterior del mismo producto; esta entrega no instala actualizaciones automáticamente.
