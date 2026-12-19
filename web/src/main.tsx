import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
// Compiled by vite-stylex.ts from this app's own stylex.create() calls.
import 'virtual:stylex.css'
import { initPostHog } from './lib/posthog'
import { isMarketingFrontDoor, loadRuntimeConfig } from './lib/runtimeConfig'

async function bootstrap() {
  const config = await loadRuntimeConfig()
  initPostHog(config.posthogToken)

  const root = createRoot(document.getElementById('root')!)
  // Keep the dashboard and its authenticated data requests off the public site.
  // Clerk still owns OAuth callbacks, including those arriving on the bare host.
  if (isMarketingFrontDoor(config) && !window.location.hash.includes('sso-callback')) {
    const { Landing } = await import('./pages/Landing')
    root.render(<StrictMode><Landing /></StrictMode>)
    return
  }

  const [{ default: App }, { ClerkProvider }] = await Promise.all([import('./App.tsx'), import('@clerk/clerk-react')])
  const clerkKey = config.clerkPublishableKey
  root.render(
    <StrictMode>
      {clerkKey ? (
        <ClerkProvider publishableKey={clerkKey} afterSignOutUrl="/">
          <App />
        </ClerkProvider>
      ) : (
        <App />
      )}
    </StrictMode>,
  )
}

void bootstrap()
