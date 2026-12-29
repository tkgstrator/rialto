import '@/i18n'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@/index.css'
import { ThemeProvider } from 'next-themes'
import { App } from './App'
import { registerServiceWorker } from './pwa'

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
