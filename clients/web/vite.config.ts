import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('.', import.meta.url));
export default defineConfig(({ mode }) => ({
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
