import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// `npm run dev:dashboard` serves the Vue app with HMR on :5173 and proxies the API to the
// harness server (`node src/cli.ts dashboard`, :4848). `npm run build` emits dashboard/dist,
// which the harness server serves in production. Every URL is relative (`base: './'`, `api/…`), so the dashboard also
// works under a path prefix, e.g. Rancher's service proxy (/k8s/clusters/<id>/api/v1/namespaces/<ns>/services/…/proxy/).
export default defineConfig({
  root:    fileURLToPath(new URL('.', import.meta.url)),
  base:    './',
  plugins: [vue()],
  build:   {
    outDir:      'dist',
    emptyOutDir: true,
    sourcemap:   true
  },
  server:  {
    port:  5173,
    proxy: {
      '/api': {
        target:       'http://127.0.0.1:4848',
        changeOrigin: false
      }
    }
  }
});
