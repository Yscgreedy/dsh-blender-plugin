import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { PLUGIN_VERSION } from '../lib/constants.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: path.join(HERE, 'panel'),
  define: { __PLUGIN_VERSION__: JSON.stringify(PLUGIN_VERSION) },
  plugins: [viteSingleFile()],
  build: {
    outDir: path.join(HERE, 'dist'),
    commonjsOptions: { include: [/node_modules/, /src[\\/]client[\\/]/] },
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      input: path.join(HERE, 'panel', 'index.html'),
    },
  },
})
