import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import federation from '@originjs/vite-plugin-federation'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function resolveDashboardBuildLabel(): string {
  const envLabel = (process.env.WEBBIOS_CORE_BUILD_LABEL || '').trim()
  if (envLabel) return envLabel
  const pkgPath = path.resolve(__dirname, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown }
  const pkgVersion = typeof pkg.version === 'string' ? pkg.version.trim() : ''
  if (!pkgVersion) {
    throw new Error(`Missing version in ${pkgPath}; refusing to build Dashboard without a build label (K8).`)
  }
  return pkgVersion
}

const coreBuildLabel = resolveDashboardBuildLabel()

function guessAssetContentType(relPath: string): string {
  if (relPath.endsWith('.js') || relPath.endsWith('.mjs')) return 'application/javascript'
  if (relPath.endsWith('.css')) return 'text/css'
  return 'application/octet-stream'
}

function walkFiles(dir: string, root: string): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkFiles(full, root))
    else out.push(path.relative(root, full).replace(/\\/g, '/'))
  }
  return out.sort()
}

export default defineConfig({
  define: {
    __WEBBIOS_DASHBOARD_BUILD_LABEL__: JSON.stringify(coreBuildLabel),
  },
  plugins: [
    react(),
    {
      name: 'webbios-build-label-meta',
      transformIndexHtml(html) {
        const escaped = coreBuildLabel.replace(/["&<>]/g, '')
        return html.replace(
          '<meta name="robots" content="noindex, nofollow" />',
          `<meta name="robots" content="noindex, nofollow" />\n  <meta name="webbios-build" content="${escaped}" />`
        )
      },
    },
    {
      name: 'webbios-assets-manifest',
      closeBundle() {
        const distDir = path.resolve(__dirname, 'dist')
        const assetsDir = path.join(distDir, 'assets')
        if (!fs.existsSync(assetsDir)) return
        const files = walkFiles(assetsDir, distDir)
          .filter((rel) => /\.(m?js|css)$/i.test(rel))
          .map((rel) => {
            const bytes = fs.readFileSync(path.join(distDir, rel))
            const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
            return {
              path: `/${rel}`,
              sha256,
              bytes: bytes.byteLength,
              contentType: guessAssetContentType(rel),
            }
          })
        const manifest = {
          schemaVersion: '1.0.0',
          buildLabel: coreBuildLabel,
          files,
        }
        fs.writeFileSync(path.join(distDir, 'assets-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
      },
    },
    federation({
      name: 'webbiosDashboard',
      // Static unverified remote entries removed; dynamic remotes are loaded via RemoteAppLoader trust boundary.
      remotes: {},
      shared: ['react', 'react-dom', 'react-router-dom', '@webbios/ui', 'i18next', 'react-i18next']
    })
  ],
  build: {
    modulePreload: false,
    target: 'esnext',
    minify: false,
    cssCodeSplit: false
  }
})
