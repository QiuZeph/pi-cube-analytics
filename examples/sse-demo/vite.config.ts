import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Keep built index.html clean and compatible with strict static whitelists,
 * relative paths (./app.js, ./style.css), and same-origin proxy policies.
 */
function stripCrossOriginPlugin(): Plugin {
  return {
    name: 'sse-demo-strip-crossorigin',
    enforce: 'post',
    transformIndexHtml(html) {
      return html.replace(/\s+crossorigin(?:="[^"]*")?/g, '');
    },
  };
}

export default defineConfig({
  root: __dirname,
  base: './',
  publicDir: false,
  plugins: [vue(), stripCrossOriginPlugin()],
  define: {
    __VUE_OPTIONS_API__: false,
    __VUE_PROD_DEVTOOLS__: false,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3299',
      '/health': 'http://127.0.0.1:3299',
      '/auth': 'http://127.0.0.1:3299',
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'public'),
    emptyOutDir: true,
    assetsDir: '',
    cssCodeSplit: false,
    modulePreload: false,
    sourcemap: false,
    target: 'es2022',
    rolldownOptions: {
      input: path.resolve(__dirname, 'index.html'),
      output: {
        format: 'es',
        codeSplitting: false,
        entryFileNames: 'app.js',
        chunkFileNames: 'app.js',
        assetFileNames(assetInfo) {
          const names = assetInfo.names ?? [];
          if (names.some((name) => name.endsWith('.css'))) {
            return 'style.css';
          }
          return '[name][extname]';
        },
      },
    },
  },
});
