import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { execSync } from 'child_process'
import { readFileSync } from 'fs'

// What a feedback report says the app is (issue #49).
const appVersion = (JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version: string }).version
const appCommit = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return 'unknown'
  }
})()

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_COMMIT__: JSON.stringify(appCommit),
  },
  server: {
    host: process.env.VITE_HOST || (process.env.TAILSCALE === 'true' ? '0.0.0.0' : undefined),
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.BACKEND_PROXY_URL || 'http://localhost:3000',
        changeOrigin: true,
        // changeOrigin rewrites Host to the API's; X-Forwarded-Host keeps the
        // browser's, so the API can tell this page is same-origin with the
        // request it proxies (timeline/src/api/cors.ts, isUntrustedBrowserRequest).
        xfwd: true,
        ws: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules')) {
            if (id.includes('cose-bilkent')) {
              return 'vendor-cose-bilkent'
            }
            if (id.includes('dagre')) {
              return 'vendor-dagre'
            }
            if (id.includes('cytoscape')) {
              return 'vendor-cytoscape'
            }
            if (id.includes('d3')) {
              return 'vendor-d3'
            }
            if (id.includes('@tanstack/react-query') || id.includes('@tanstack/query-devtools')) {
              return 'vendor-query'
            }
            if (id.includes('axios')) {
              return 'vendor-axios'
            }
            if (id.includes('react') || id.includes('react-dom') || id.includes('react-router') || id.includes('zustand')) {
              return 'vendor-react'
            }
          }
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@/components': path.resolve(__dirname, './src/components'),
      '@/hooks': path.resolve(__dirname, './src/hooks'),
      '@/services': path.resolve(__dirname, './src/services'),
      '@/types': path.resolve(__dirname, './src/types'),
      '@/utils': path.resolve(__dirname, './src/utils'),
      '@/stores': path.resolve(__dirname, './src/stores'),
      // The shared date and calendar package, compiled from source with the app.
      '@althistory/calendar': path.resolve(__dirname, '../calendar/src/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
  },
})