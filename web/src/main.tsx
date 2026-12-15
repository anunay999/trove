import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ClerkProvider } from '@clerk/clerk-react'
import './index.css'
// Compiled by vite-stylex.ts from this app's own stylex.create() calls.
import 'virtual:stylex.css'
import App from './App.tsx'
import { initPostHog } from './lib/posthog'
import { loadRuntimeConfig } from './lib/runtimeConfig'

async function bootstrap() {
  const config = await loadRuntimeConfig()
  initPostHog(config.posthogToken)

  const clerkKey = config.clerkPublishableKey

  createRoot(document.getElementById('root')!).render(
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
