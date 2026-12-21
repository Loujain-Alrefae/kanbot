import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState, useSyncExternalStore } from "react"
import { Link, useNavigate } from "react-router"
import { ApiError } from "@/api/client"
import { receivedInvitationsApi } from "@/api/receivedInvitations"
import { AuthLayout } from "@/features/auth/components/AuthLayout"
import { authLink } from "@/features/auth/lib/destination"
import { emailVerificationKey } from "@/features/auth/hooks/useEmailVerification"
import { useLogout } from "@/features/auth/hooks/useLogout"
import { useAuthStore } from "@/store/auth.store"
import { Button, buttonVariants } from "@/components/ui/button"
import { clearInvitation, currentInvitation, invitationRoute, receivedRoute, subscribeToInvitation } from "./link"

const login = authLink("/login", invitationRoute)
const register = authLink("/register", invitationRoute)
const verify = "/verify-email?" + new URLSearchParams({ redirect: invitationRoute }).toString()

function ClaimInvitation({ token }: { token: string }) {
    const navigate = useNavigate()
    const cache = useQueryClient()
    const logout = useLogout()
    const [attempt, setAttempt] = useState(0)
    const [failure, setFailure] = useState<"unavailable" | "verify" | "throttled" | "retry">()

    useEffect(() => {
        let active = true
        const controller = new AbortController()
        // Schedule after the initial effect so StrictMode's rehearsal never sends a second claim.
        queueMicrotask(() => {
            if (!active || currentInvitation() !== token) return
            void receivedInvitationsApi.claim(token, controller.signal).then(({ id }) => {
                if (!active || currentInvitation() !== token) return
                void navigate(receivedRoute, { replace: true, state: { invitationId: id } })
                clearInvitation()
            }).catch((error: unknown) => {
                if (!active) return
                const status = error instanceof ApiError ? error.status : 0
                if (status === 403) void cache.invalidateQueries({ queryKey: emailVerificationKey(useAuthStore.getState().sessionVersion) })
                setFailure(status === 403 ? "verify" : status === 429 ? "throttled" :
                    status === 400 || status === 404 || status === 409 ? "unavailable" : "retry")
            })
        })
        return () => { active = false; controller.abort() }
    }, [attempt, cache, navigate, token])

    if (!failure) return <p role="status">Checking invitation…</p>
    if (failure === "verify") return <Link className={buttonVariants()} to={verify}>Verify Email</Link>
    if (failure === "unavailable") return <>
        <p role="alert">This invitation is unavailable or cannot be used with your current account. Sign in with the invited email address or request a new invitation.</p>
        <Button onClick={() => { logout(); void navigate(login, { replace: true }) }}>Switch account</Button>
    </>
    return <>
        <p role="alert">{failure === "throttled" ? "Too many requests. Wait before trying again." : "We couldn't check the invitation. Try again."}</p>
        <Button onClick={() => { setFailure(undefined); setAttempt(attempt + 1) }}>Retry</Button>
    </>
}

export function InvitationLinkPage() {
    const token = useSyncExternalStore(subscribeToInvitation, currentInvitation)
    const signedIn = useAuthStore((state) => Boolean(state.token))

    let content
    if (!token) content = <>
        <p>Reopen the invitation link from your email to continue.</p>
        {signedIn && <Link className={buttonVariants({ variant: "outline" })} to={receivedRoute}>Received Invitations</Link>}
    </>
    else if (!signedIn) content = <>
        <Link className={buttonVariants()} to={login}>Log in</Link>
        <Link className={buttonVariants({ variant: "outline" })} to={register}>Create account</Link>
    </>
    // Claim checks verified email before looking up or linking an invitation.
    else content = <ClaimInvitation token={token} />

    return <AuthLayout title="Project invitation" subtitle="Sign in with the invited email address to review the invitation.">
        <div className="flex flex-wrap items-center justify-center gap-3 text-center text-sm">{content}</div>
    </AuthLayout>
}
