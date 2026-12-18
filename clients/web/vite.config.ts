import { defineConfig, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('.', import.meta.url));
const apps = fileURLToPath(new URL('../../apps', import.meta.url));

// The root is clients/web, so Vite only watches files already in the module
// graph outside it. Watching apps/ lets `import.meta.glob('../../apps/*/web/index.tsx')`
// in main.tsx see a new app's entry point without restarting the server.
const watchApps = (): Plugin => ({
  name: 'suite-watch-apps',
  apply: 'serve',
  configureServer(server) {
    server.watcher.add(apps);
  },
});

export default defineConfig(({ mode }) => ({
  plugins: [watchApps()],
  resolve: {
    alias: {
      '@suite/client-runtime': fileURLToPath(
        new URL(mode === 'macos' ? '../macos/runtime.ts' : './runtime.ts', import.meta.url),
      ),
    },
  },
  root,
  server: { fs: { allow: [root + '../../', root + '../../../offline-protocol-sdk/bindings/web'] } },
  optimizeDeps: { exclude: ['@offline-protocol/web'] },
  worker: { format: 'es' },
  build: { target: 'es2022' },
}));
