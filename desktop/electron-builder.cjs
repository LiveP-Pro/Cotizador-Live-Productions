'use strict';

const path = require('node:path');
const { PRODUCTS } = require('./scripts/stage.cjs');

module.exports = function configuration(productId, { arch = process.arch, platform = process.platform } = {}) {
  // electron-builder discovers this file even when its API receives a config.
  // The wrapper supplies the complete configuration; reject unscoped CLI use.
  if (productId && typeof productId === 'object') {
    if (!process.env.DESKTOP_BUILD_PRODUCT) throw new Error('Use npm run build -- --product equipo|luxury; el producto debe ser explícito.');
    return {};
  }
  const product = PRODUCTS[productId];
  if (!product) throw new Error(`Producto desconocido: ${productId}`);
  const stage = path.join(__dirname, '.stage', productId);
  return {
    appId: product.appId,
    productName: product.name,
    electronVersion: require('./package.json').devDependencies.electron,
    directories: { app: stage, output: path.join(__dirname, 'dist', productId, `${platform}-${arch}`), buildResources: path.join(stage, 'build') },
    asar: true,
    asarUnpack: ['runtime/backend-entry.cjs', 'runtime/ocr.cjs', 'resources/backend/**/*', ...(productId === 'equipo' ? ['node_modules/**/*'] : [])],
    npmRebuild: false,
    nodeGypRebuild: false,
    files: ['package.json', 'product.json', 'assets-manifest.json', 'runtime/*.cjs', 'resources/ui/**/*', 'resources/backend/**/*', ...(productId === 'equipo' ? ['node_modules/**/*'] : ['!node_modules/**/*']), '!**/.env', '!**/.env.*', '!**/*.sqlite', '!**/*.sqlite-*', '!**/*.db', '!**/inventory-initial-state.json'],
    artifactName: `${productId}-\${version}-\${os}-\${arch}.\${ext}`,
    publish: null,
    mac: {
      target: [{ target: 'dmg', arch: ['x64', 'arm64'] }, { target: 'zip', arch: ['x64', 'arm64'] }],
      category: 'public.app-category.business',
      icon: path.join(stage, 'build', 'icon.png'),
      minimumSystemVersion: '13.0.0',
      identity: '-',
      hardenedRuntime: false,
      notarize: false,
      gatekeeperAssess: false
    },
    dmg: { sign: false },
    win: {
      target: [{ target: 'nsis', arch: ['x64'] }],
      icon: path.join(stage, 'build', 'icon.png'),
      requestedExecutionLevel: 'asInvoker',
      signAndEditExecutable: true
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      deleteAppDataOnUninstall: false,
      runAfterFinish: true,
      shortcutName: product.name
    }
  };
};
