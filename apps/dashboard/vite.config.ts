import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import federation from '@originjs/vite-plugin-federation'

const coreBuildLabel = (process.env.WEBBIOS_CORE_BUILD_LABEL || '1.0.0-rc.6').trim() || '1.0.0-rc.6'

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
