import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { PrivacyPolicy } from './components/PrivacyPolicy.tsx'
import { initAnalytics } from './lib/analytics.ts'
import { installPureCanvasAgent } from './lib/ai/bridge.ts'

const isPrivacyPage = window.location.pathname.replace(/\/+$/, '') === '/privacy'

// Install at module load, not from a React effect: a tab that was open before
// the feature shipped (or was hot-reloaded) never re-runs a mount effect, and
// agents then see `window.purecanvas` as undefined.
if (!isPrivacyPage) installPureCanvasAgent()

initAnalytics()


createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isPrivacyPage ? <PrivacyPolicy /> : <App />}
  </StrictMode>,
)
