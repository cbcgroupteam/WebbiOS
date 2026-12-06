import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import federation from '@originjs/vite-plugin-federation'

export default defineConfig({
  plugins: [
    react(),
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
