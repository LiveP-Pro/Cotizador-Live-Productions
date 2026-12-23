'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const desktopRoot = path.resolve(__dirname, '..');
const sourceRoot = path.resolve(desktopRoot, '..');

const PRODUCTS = Object.freeze({
  equipo: Object.freeze({ id: 'equipo', name: 'Equipo Live Productions', appId: 'com.liveproductionsgt.equipo', startPath: '/index.html#requerimiento-equipo', icon: 'assets/logo-live-productions.png' }),
  luxury: Object.freeze({ id: 'luxury', name: 'Luxury Travel', appId: 'com.liveproductionsgt.luxury', startPath: '/luxury/?module=dashboard', icon: 'luxury/public/assets/pwa-icon-512.png' })
});

// Explicit frontend allowlists: never copy a source directory recursively.
// The catalog route is a placeholder; private data comes only from import.
const UI_FILES = Object.freeze({
  equipo: Object.freeze([
    'index.html', 'app.js', 'live-access.js', 'styles.css',
    'equipment-catalog.js', 'equipment-inventory.js', 'equipment-service-import.js',
    'equipment-name-picker.js', 'equipment-event-personalizer.js', 'equipment-extras-library.js',
    'equipment-workspace.js', 'equipment-identity.js', 'equipment-document-audit.js',
    'equipment-report-viewer.js', 'equipment-import-identity.js', 'equipment-location.js',
    'equipment-draft-substitutions.js', 'equipment-transfer-presentation.js', 'equipment-draft-transfers.js',
    'equipment-planner.js', 'equipment-batch-events.js', 'equipment.js', 'equipment-handoffs.js',
    'warehouse-import-review.js', 'warehouse-import-corrections.js', 'inventory.js',
    'warehouse-module.html', 'warehouse-inventory.css', 'equipment-service-import.css',
    'equipment-name-picker.css', 'equipment-event-personalizer.css', 'equipment-extras-library.css',
    'equipment-workspace.css', 'equipment-planner.css', 'equipment-batch-events.css',
    'equipment-report-viewer.css', 'equipment-draft-transfers.css',
    'assets/logo-live-productions.jpeg', 'assets/logo-live-productions.png', 'assets/logo-luxury-travel.png',
    'assets/montaje-forrado-blanco-2026.jpeg', 'assets/montaje-forrado-negro-2026.jpeg'
  ]),
  luxury: Object.freeze([
    'index.html', 'app.js', 'styles.css', 'vendor/html2canvas.min.js', 'vendor/html2canvas.LICENSE.txt',
    'assets/mark.svg', 'assets/logo-luxury-travel.png', 'assets/pwa-icon-192.png',
    'assets/apple-touch-icon.png', 'assets/pwa-icon-512.png', 'assets/pwa-maskable-512.png',
    'assets/driver-itinerary-hero.png', 'assets/client-itinerary-hero.png', 'assets/quote-hero.png',
    'assets/quote-template-master.png', 'assets/quote-template-permanent.png', 'assets/quote-template-full.png',
    'assets/quote-template-master-2x.png', 'assets/quote-template-luxury-2026.jpeg', 'assets/quote-template-hero.jpeg'
  ])
});
const RUNTIME_FILES = Object.freeze(['main.cjs', 'preload.cjs', 'policy.cjs', 'protocol.cjs', 'files.cjs', 'backend-entry.cjs', 'ocr.cjs', 'data.cjs', 'pdf.cjs']);

async function installProductionDependencies(stageDir, appPackage) {
  if (!Object.keys(appPackage.dependencies).length) {
    await fs.rm(path.join(stageDir, 'node_modules'), { recursive: true, force: true });
    return;
  }
  const lock = JSON.parse(await fs.readFile(path.join(desktopRoot, 'package-lock.json'), 'utf8'));
  lock.name = appPackage.name;
  lock.version = appPackage.version;
  lock.packages[''] = { name: appPackage.name, version: appPackage.version, license: appPackage.license, dependencies: appPackage.dependencies, engines: { node: '>=24.0.0' } };
  const lockText = JSON.stringify(lock, null, 2) + '\n';
  await fs.writeFile(path.join(stageDir, 'package-lock.json'), lockText);
  const fingerprint = crypto.createHash('sha256').update(`${process.platform}/${process.arch}\0${lockText}`).digest('hex');
  const marker = path.join(stageDir, '.dependencies-lock');
  if (await fs.readFile(marker, 'utf8').catch(() => '') === fingerprint && await fs.stat(path.join(stageDir, 'node_modules')).then(stat => stat.isDirectory(), () => false)) return;
  const npmCli = process.env.npm_execpath || (process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    : await fs.realpath(execFileSync('which', ['npm'], { encoding: 'utf8' }).trim()));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stageDir, stdio: 'inherit', env: process.env });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`No se pudieron preparar las dependencias offline (${code}).`)));
  });
  await fs.writeFile(marker, fingerprint);
}

function resolveSourceCommit(explicit) {
  let commit = explicit || process.env.DESKTOP_SOURCE_COMMIT || process.env.GITHUB_SHA;
  if (!commit) {
    try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { commit = require('../package.json').sourceCommit; }
  }
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) throw new Error('DESKTOP_SOURCE_COMMIT debe ser un SHA Git.');
  if (process.env.CI && commit.length !== 40) throw new Error('CI requiere el SHA Git completo.');
  return commit;
}

async function writeIcon(source, destination) {
  const { PNG } = require('pngjs');
  const original = PNG.sync.read(await fs.readFile(source));
  const size = 1024;
  const icon = new PNG({ width: size, height: size });
  icon.data.fill(255);
  const factor = Math.min(size * 0.88 / original.width, size * 0.88 / original.height);
  const width = Math.round(original.width * factor);
  const height = Math.round(original.height * factor);
  const left = Math.floor((size - width) / 2);
  const top = Math.floor((size - height) / 2);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(original.height - 1, Math.max(0, (y + 0.5) / factor - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(y0 + 1, original.height - 1), fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(original.width - 1, Math.max(0, (x + 0.5) / factor - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(x0 + 1, original.width - 1), fx = sx - x0;
      const sample = channel => {
        const a = original.data[(y0 * original.width + x0) * 4 + channel];
        const b = original.data[(y0 * original.width + x1) * 4 + channel];
        const c = original.data[(y1 * original.width + x0) * 4 + channel];
        const d = original.data[(y1 * original.width + x1) * 4 + channel];
        return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
      };
      const alpha = sample(3) / 255;
      const dest = ((y + top) * size + x + left) * 4;
      for (let channel = 0; channel < 3; channel++) icon.data[dest + channel] = Math.round(sample(channel) * alpha + 255 * (1 - alpha));
    }
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, PNG.sync.write(icon));
}

async function stageProduct(productId, options = {}) {
  const product = PRODUCTS[productId];
  if (!product) throw new Error(`Producto desconocido: ${productId}`);
  const { transformAsset } = require('../frontend.cjs');
  const { BACKEND_FILES, transformBackend } = require('../backend.cjs');
  const stageDir = path.join(desktopRoot, '.stage', productId);
  await fs.mkdir(stageDir, { recursive: true });
  // Keep only the dependency cache; every application/source file is regenerated.
  for (const entry of await fs.readdir(stageDir)) {
    if (!['node_modules', '.dependencies-lock'].includes(entry)) await fs.rm(path.join(stageDir, entry), { recursive: true, force: true });
  }
  const files = {};
  const digests = [];
  async function save(relativePath, content) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    await fs.mkdir(path.dirname(path.join(stageDir, relativePath)), { recursive: true });
    await fs.writeFile(path.join(stageDir, relativePath), bytes);
    digests.push(`${relativePath}\0${crypto.createHash('sha256').update(bytes).digest('hex')}`);
  }
  for (const relativePath of UI_FILES[productId]) {
    const original = path.join(sourceRoot, productId === 'luxury' ? 'luxury/public' : '', relativePath);
    const content = productId === 'equipo' && relativePath === 'equipment-catalog.js'
      ? Buffer.from('// Datos privados cargados por el motor local desde la copia importada.\n')
      : transformAsset(relativePath, await fs.readFile(original), productId);
    const urlPath = `${productId === 'luxury' ? '/luxury/' : '/'}${relativePath}`;
    const destination = `resources/ui${urlPath}`;
    await save(destination, content);
    files[urlPath] = destination;
  }
  const index = productId === 'luxury' ? '/luxury/index.html' : '/index.html';
  files[productId === 'luxury' ? '/luxury/' : '/'] = files[index];
  if (productId === 'luxury') files['/luxury'] = files[index];
  for (const relativePath of BACKEND_FILES[productId]) {
    if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).some(part => part === '..') || /(?:^|\/)(?:\.env|data|backups?|inventory-initial-state\.json)(?:\/|$)/i.test(relativePath)) throw new Error(`Archivo backend no permitido: ${relativePath}`);
    const original = await fs.readFile(path.join(sourceRoot, relativePath));
    await save(`resources/backend/${relativePath}`, transformBackend(relativePath, original, productId));
  }
  await save('resources/backend/package.json', JSON.stringify({ private: true, type: 'commonjs' }) + '\n');
  for (const filename of RUNTIME_FILES) await save(`runtime/${filename}`, await fs.readFile(path.join(desktopRoot, 'runtime', filename)));
  await save('assets-manifest.json', JSON.stringify({ files }, null, 2) + '\n');
  const version = require('../package.json').version;
  const toolPackage = require('../package.json');
  const appPackage = { name: `live-desktop-${productId}`, productName: product.name, version, description: `${product.name}: aplicación de escritorio offline`, author: 'Live Productions', license: 'UNLICENSED', main: 'runtime/main.cjs', dependencies: productId === 'equipo' ? toolPackage.dependencies : {}, overrides: toolPackage.overrides };
  await save('package.json', JSON.stringify(appPackage, null, 2) + '\n');
  if (!options.skipDependencies) await installProductionDependencies(stageDir, appPackage);
  digests.push(`production-dependencies\0${crypto.createHash('sha256').update(await fs.readFile(path.join(desktopRoot, 'package-lock.json'))).digest('hex')}`);
  const metadata = {
    id: product.id, name: product.name, version,
    serverOrigin: 'http://localhost', startPath: product.startPath,
    sourceCommit: resolveSourceCommit(options.sourceCommit),
    contentSha256: crypto.createHash('sha256').update(digests.sort().join('\n')).digest('hex'),
    mode: 'offline'
  };
  await save('product.json', JSON.stringify(metadata, null, 2) + '\n');
  if (!options.skipIcon) await writeIcon(path.join(sourceRoot, product.icon), path.join(stageDir, 'build/icon.png'));
  return { stageDir, product: metadata, manifest: { files } };
}

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (require.main === module) {
  const productIds = argument('product') ? [argument('product')] : Object.keys(PRODUCTS);
  (async () => {
    for (const id of productIds) {
      const staged = await stageProduct(id, { sourceCommit: argument('source-commit') });
      console.log(`${staged.product.name}: ${staged.stageDir} (${Object.keys(staged.manifest.files).length} rutas públicas)`);
    }
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { PRODUCTS, UI_FILES, RUNTIME_FILES, stageProduct, resolveSourceCommit, installProductionDependencies };
