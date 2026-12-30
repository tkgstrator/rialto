import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@/index.css'
import { ThemeProvider } from 'next-themes'
import { App } from './App'
import { registerServiceWorker } from './pwa'

const PRELOAD_RELOAD_KEY = 'rialto_preload_reload_at'
const PRELOAD_RELOAD_COOLDOWN_MS = 30_000

window.addEventListener('vite:preloadError', () => {
  try {
    const previous = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY))
    const now = Date.now()
    if (!Number.isFinite(previous) || now - previous > PRELOAD_RELOAD_COOLDOWN_MS) {
      sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now))
      window.location.reload()
    }
  } catch {
    // If storage is unavailable, let RouteErrorFallback present the Reload button.
  }
})

registerServiceWorker()

const container = document.getElementById('root')
if (container === null) throw new Error('index.html has no #root element')

createRoot(container).render(
  <StrictMode>
    <ThemeProvider attribute='class' defaultTheme='system' storageKey='theme'>
      <App />
    </ThemeProvider>
  </StrictMode>
)
