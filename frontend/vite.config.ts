import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { execSync } from 'child_process'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { buildIdOf, stampServiceWorker } from './src/offline/serviceWorkerBuild'

// What a feedback report says the app is (issue #49).
const appVersion = (JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version: string }).version
const appCommit = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return 'unknown'
  }
})()

// What the dev server may read from disk and hand to a browser (issue #73).
// Vite's default is the whole workspace, i.e. the repository root, which holds
// timeline/data (every graph and the API key store); with
// `start-local.sh --tailscale` that went to the whole tailnet, keyless, through
// /@fs/. The app is built from frontend/, calendar/src (the
// `@althistory/calendar` alias) and dependencies hoisted to the root
// node_modules -- and nothing else.
const repoRoot = path.resolve(__dirname, '..')
const servedDirs = [__dirname, path.resolve(repoRoot, 'calendar/src'), path.resolve(repoRoot, 'node_modules')]
// Vite's own defaults, plus the backend workspace's link in the root
// node_modules (`temporal-graph-backend` -> ../timeline), through which the
// allowed node_modules would otherwise reach timeline/data.
const deniedFiles = ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/temporal-graph-backend/**']

// Host names the dev server answers to beyond localhost and IP addresses
// (Vite refuses any other Host header, against DNS rebinding).
// `start-local.sh --tailscale` sets this to the machine's MagicDNS names.
const extraAllowedHosts = (process.env.ALTHISTORY_DEV_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter((host) => host.length > 0)

function isLoopback(address: string | undefined): boolean {
  if (!address) return false
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
}

/**
 * `/__open-in-editor` opens a file of this checkout in the developer's editor.
 * That is for the developer's own browser; refuse it from any other address
 * (the dev server is on the tailnet under `start-local.sh --tailscale`).
 */
const openInEditorLoopbackOnly: Plugin = {
  name: 'althistory:open-in-editor-loopback-only',
  configureServer(server) {
    server.middlewares.use('/__open-in-editor', (req, res, next) => {
      if (isLoopback(req.socket.remoteAddress)) return next()
      res.statusCode = 403
      res.end('Forbidden')
    })
  },
}

/**
 * `precache-manifest.json`: every script, stylesheet and font the build made,
 * for the service worker (public/sw.js) to cache at install (Req 14.2). The
 * views and dialogs are their own chunks (#103), fetched only when opened, so
 * the page's own references are not enough to open them offline. The paths
 * are relative to the site's base, as the worker resolves them.
 *
 * It also stamps the copied `sw.js` with an id of the build
 * (src/offline/serviceWorkerBuild.ts), so each deploy installs a new worker
 * that caches its own files and drops the old ones.
 */
function precacheManifest(): Plugin {
  let files: string[] = []
  return {
    name: 'althistory:precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      files = Object.keys(bundle)
        .filter((file) => /\.(?:js|css|woff2)$/.test(file))
        .sort()
      this.emitFile({ type: 'asset', fileName: 'precache-manifest.json', source: `${JSON.stringify(files, null, 2)}\n` })
    },
    // After the public directory (and so sw.js) has been copied.
    writeBundle(options) {
      const worker = path.join(options.dir ?? path.resolve(__dirname, 'dist'), 'sw.js')
      if (!existsSync(worker)) return
      writeFileSync(worker, stampServiceWorker(readFileSync(worker, 'utf8'), buildIdOf(files)))
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), openInEditorLoopbackOnly, precacheManifest()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_COMMIT__: JSON.stringify(appCommit),
  },
  server: {
    // An address to listen on (`start-local.sh --tailscale` gives the
    // Tailscale IP); otherwise Vite's default, localhost.
    host: process.env.VITE_HOST || undefined,
    port: 5173,
    allowedHosts: extraAllowedHosts,
    fs: {
      strict: true,
      allow: servedDirs,
      deny: deniedFiles,
    },
    proxy: {
      '/api': {
        target: process.env.BACKEND_PROXY_URL || 'http://localhost:3000',
        changeOrigin: true,
        ws: true,
        // changeOrigin rewrites Host to the API's; X-Forwarded-Host keeps the
        // browser's, so the API can tell this page is same-origin with the
        // request it proxies (timeline/src/api/cors.ts, isUntrustedBrowserRequest).
        // Every proxied request also reaches the backend from 127.0.0.1;
        // X-Forwarded-For passes on who actually sent it, so per-client
        // limits stay per client when the backend trusts this proxy
        // (TRUST_PROXY=loopback, which start-local.sh --tailscale sets).
        xfwd: true,
      },
      // The CLI's `--url http://<host>:5173` asks /health first; without this
      // the SPA would answer it.
      '/health': {
        target: process.env.BACKEND_PROXY_URL || 'http://localhost:3000',
        changeOrigin: true,
        xfwd: true,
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