'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { stageProduct } = require('./stage.cjs');
const configuration = require('../electron-builder.cjs');

function argument(args, name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Falta el valor de --${name}`);
  return args[index + 1];
}

async function sha256(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function run(args = process.argv.slice(2)) {
  const productId = argument(args, 'product');
  if (!productId) throw new Error('Indique --product equipo o --product luxury.');
  const platform = argument(args, 'platform', process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : '');
  const arch = argument(args, 'arch', process.arch);
  if (arch !== process.arch) throw new Error('Compile cada arquitectura en su runner nativo; las dependencias offline incluyen módulos nativos.');
  const staged = await stageProduct(productId, { sourceCommit: argument(args, 'source-commit') });
  if (args.includes('--stage-only')) return staged;
  if (args.includes('--run')) {
    const executable = require('electron');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await new Promise((resolve, reject) => {
      const child = spawn(executable, [staged.stageDir], { stdio: 'inherit', env });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Electron terminó con código ${code}`)));
    });
    return staged;
  }
  if (!['mac', 'win'].includes(platform)) throw new Error('La plataforma debe ser mac o win.');
  if (!['x64', 'arm64'].includes(arch) || (platform === 'win' && arch !== 'x64')) throw new Error('Arquitectura no compatible con los instaladores configurados.');
  if ((platform === 'mac' && process.platform !== 'darwin') || (platform === 'win' && process.platform !== 'win32')) {
    throw new Error('Compile en el sistema operativo de destino; use la matriz nativa de GitHub Actions.');
  }
  const { build, Platform, Arch } = require('electron-builder');
  const config = configuration(productId, { platform, arch });
  await fs.rm(config.directories.output, { recursive: true, force: true });
  const targets = platform === 'mac' ? ['dmg', 'zip'] : ['nsis'];
  const previousProduct = process.env.DESKTOP_BUILD_PRODUCT;
  process.env.DESKTOP_BUILD_PRODUCT = productId;
  let artifacts;
  try {
    artifacts = await build({
      projectDir: path.resolve(__dirname, '..'), config,
      targets: (platform === 'mac' ? Platform.MAC : Platform.WINDOWS).createTarget(args.includes('--dir') ? ['dir'] : targets, Arch[arch]),
      publish: 'never'
    });
  } finally {
    if (previousProduct === undefined) delete process.env.DESKTOP_BUILD_PRODUCT;
    else process.env.DESKTOP_BUILD_PRODUCT = previousProduct;
  }
  if (args.includes('--dir')) return { ...staged, artifacts };
  const installers = artifacts.filter(filename => /\.(dmg|zip|exe)$/i.test(filename)).sort();
  if (installers.length !== targets.length) throw new Error(`Se esperaban ${targets.length} instaladores; se generaron ${installers.length}.`);
  const checksums = [];
  for (const filename of installers) checksums.push({ file: path.basename(filename), sha256: await sha256(filename), bytes: (await fs.stat(filename)).size });
  const prefix = `${productId}-${staged.product.version}-${platform}-${arch}`;
  await fs.writeFile(path.join(config.directories.output, `${prefix}-SHA256SUMS.txt`), checksums.map(item => `${item.sha256}  ${item.file}`).join('\n') + '\n');
  await fs.writeFile(path.join(config.directories.output, `${prefix}-build-info.json`), JSON.stringify({
    ...staged.product, platform, arch,
    electronVersion: require('../package.json').devDependencies.electron,
    electronBuilderVersion: require('../package.json').devDependencies['electron-builder'],
    signing: platform === 'mac' ? 'ad-hoc; no Apple notarization' : 'unsigned',
    artifacts: checksums
  }, null, 2) + '\n');
  console.log(`${staged.product.name}: ${installers.length} instaladores en ${config.directories.output}`);
  return { ...staged, artifacts: installers, checksums };
}

if (require.main === module) run().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
module.exports = { run, sha256 };
