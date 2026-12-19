/**
 * Metro for D-Phone mobile (#1108). The app is outside the pnpm workspace (own lockfile, Node 22) and reads two
 * shared sources directly: the device client/protocol, the design tokens and Workspace's work session client.
 */
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const root = path.resolve(__dirname, '../..');
const shared = [
  path.join(root, 'packages/device-protocol/src'),
  path.join(root, 'packages/ui/src'),
  // the lease link, Agent API client and disposition helpers, shared with D-Phone desktop (#1340)
  path.join(root, 'packages/agent-work/src'),
  // the work session lease client of Workspace (#1115); it imports nothing
  path.join(root, 'apps/workspace/src'),
];

const config = getDefaultConfig(__dirname);
config.watchFolders = shared;
// shared files import their neighbours as `./protocol.js` (NodeNext style); here they are TypeScript
const resolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const fromShared = shared.some((folder) => context.originModulePath.startsWith(folder));
  if (fromShared && moduleName.startsWith('.') && moduleName.endsWith('.js')) {
    return context.resolveRequest(context, moduleName.replace(/\.js$/, ''), platform);
  }
  return resolve
    ? resolve(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform);
};
// this app's node_modules first: the shared sources import no packages, and the repo root has a pnpm tree
config.resolver.nodeModulesPaths = [path.join(__dirname, 'node_modules')];

module.exports = config;
