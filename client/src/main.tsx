import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { RouterProvider } from "react-router/dom"
import { toast } from "sonner"
import "@fontsource-variable/inter"
import "./index.css"
import { router } from "./router"
import { setUnauthorizedHandler } from "@/api/client"
import { SessionQueryProvider } from "@/features/auth/components/SessionQueryProvider"
import { AuthBootstrap } from "@/features/auth/components/AuthBootstrap"
import { ErrorBoundary } from "@/components/ErrorBoundary"
import { Toaster } from "@/components/ui/sonner"
import "@/store/theme.store"
import { useAuthStore } from "@/store/auth.store"

// AUTH-6: the API client already clears the session on a 401, and the route
// guard then redirects to /login. Here we only tell the user why.
useAuthStore.subscribe((state, previous) => {
  if (state.sessionVersion !== previous.sessionVersion) toast.dismiss()
})

setUnauthorizedHandler(() => {
  toast.error("Your session has expired. Please log in again.", { id: "session-expired" })
})


createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <SessionQueryProvider>
        <AuthBootstrap>
          <RouterProvider router={router} />
        </AuthBootstrap>
        <Toaster richColors position="top-right" />
      </SessionQueryProvider>
    </ErrorBoundary>
  </StrictMode>,
)