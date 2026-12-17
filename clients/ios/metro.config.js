const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const sdk = path.resolve(root, '../offline-protocol-sdk/bindings/react-native');
module.exports = mergeConfig(getDefaultConfig(__dirname), {
  watchFolders: [root, sdk],
  resolver: {
    nodeModulesPaths: [path.join(root, 'node_modules')],
    blockList: [/bindings\/react-native\/node_modules\/.*/, /\/ios\/Pods\/.*/],
  },
});
