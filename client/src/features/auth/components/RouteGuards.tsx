import { useEffect, useState } from "react"
import { Navigate, Outlet, useLocation } from "react-router"
import { authLink, safeAuthDestination } from "../lib/destination"
import { useAuthStore } from "@/store/auth.store"

/* Signed-out users go to /login and return to where they were after logging in  */
export function ProtectedRoute() {
    const token = useAuthStore((s) => s.token)
    const location = useLocation()
    const signedOut = useAuthStore((s) => s.signedOut)

    if (!token) {
        return <Navigate to={signedOut ? "/login" : authLink("/login", location.pathname + location.search)} replace />
    }
    return <Outlet />
}

/* Signed-in users never see /login or /register  */
export function GuestRoute() {
    const token = useAuthStore((s) => s.token)

    if (token) return <SessionRedirect />
    return <Outlet />
}
function SessionRedirect() {
    const [destination] = useState(() => safeAuthDestination(useAuthStore.getState().returnTo) ?? "/projects")

    useEffect(() => {
        if (useAuthStore.getState().returnTo) useAuthStore.setState({ returnTo: null })
    }, [])

    return <Navigate to={destination} replace />
}

/* Redirect the root URL based on the current session. */
export function RootRedirect() {
    const token = useAuthStore((s) => s.token)

    return <Navigate to={token ? "/projects" : "/login"} replace />
}