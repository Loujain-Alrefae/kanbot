import { useState } from "react"
import { Link, useSearchParams } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import { ApiError } from "@/api/client"
import { profileKey } from "@/api/profile"
import { authApi } from "@/api/auth"
import { Button } from "@/components/ui/button"
import { useAuthStore } from "@/store/auth.store"
import { AuthFeedback } from "../components/AuthFeedback"
import { OtpForm } from "../components/OtpForm"
import { AuthLayout } from "../components/AuthLayout"
import { useAuthAction } from "../hooks/useAuthAction"
import { resendCooldownMs, useCountdown } from "../hooks/useCountdown"
import { emailVerificationKey, useEmailVerification } from "../hooks/useEmailVerification"
import { authFailure } from "../lib/auth-feedback"
import { authLink, safeAuthDestination } from "../lib/destination"

function VerificationFlow() {
    const user = useAuthStore((state) => state.user)
    const signedIn = useAuthStore((state) => Boolean(state.token))
    const version = useAuthStore((state) => state.sessionVersion)
    const [params] = useSearchParams()
    const destination = safeAuthDestination(params.get("redirect"))
    const [otpRevision, setOtpRevision] = useState(0)
    const [error, setError] = useState<string | null>(null)
    const [message, setMessage] = useState<string | null>(null)
    const status = useEmailVerification()
    const cache = useQueryClient()
    const action = useAuthAction()
    const cooldown = useCountdown()
    const throttled = useCountdown()

    function resend() {
        if (!signedIn || cooldown.seconds > 0 || throttled.seconds > 0) return
        setError(null)
        setMessage(null)
        action.run(authApi.resendEmailVerification, () => {
            cooldown.wait(resendCooldownMs)
            setMessage("If your email still needs verification, we will send a six-digit code. Enter it in this session.")
        }, (reason) => {
            const failure = authFailure(reason, "resend")
            setError(failure.message)
            if (failure.retryAfterMs) cooldown.wait(failure.retryAfterMs)
        })
    }

    function confirm(code: string) {
        if (!signedIn || throttled.seconds > 0) return
        setError(null)
        setMessage(null)
        action.run(async (signal) => {
            const verified = await authApi.confirmEmailVerification(code, signal)
            await cache.cancelQueries({ queryKey: emailVerificationKey(version), exact: true })
            return verified
        }, (verified) => {
            cache.setQueryData(emailVerificationKey(version), verified)
            void cache.invalidateQueries({ queryKey: profileKey(version), exact: true })
            setOtpRevision((value) => value + 1)
        }, (reason) => {
            const failure = authFailure(reason, "verify")
            setError(failure.message)
            if (failure.retryAfterMs) throttled.wait(failure.retryAfterMs)
            setOtpRevision((value) => value + 1)
            if (failure.restart) {
                if (!(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500) void status.refetch()
            }
        })
    }

    if (!signedIn) {
        return (
            <AuthLayout title="Log in to verify your email"
                subtitle="Log in to request a verification code.">
                <Button className="h-11 w-full" nativeButton={false} render={<Link to={authLink("/login", "/verify-email")} replace />}>Log in</Button>
            </AuthLayout>
        )
    }

    const footer = <Link to={destination && destination !== "/verify-email" ? destination : "/projects"} className="font-medium text-foreground underline underline-offset-4">{destination && destination !== "/verify-email" ? "Continue" : "Back to projects"}</Link>
    if (status.data?.emailVerifiedAt) {
        return (
            <AuthLayout title="Email verified" subtitle="Your account’s email address is verified." footer={footer}>
                {user && <p className="break-all text-center text-sm font-medium">{user.email}</p>}
            </AuthLayout>
        )
    }

    return (
        <AuthLayout title="Verify your email" focusHeading={false}
            subtitle="Request a code and enter it in the same login session."
            footer={footer}>
            <div className="space-y-4">
                {user && <p className="break-all text-center text-sm font-medium">{user.email}</p>}
                <div className="min-h-16 sm:min-h-12"><AuthFeedback error={error} status={message} /></div>
                <OtpForm key={otpRevision} label="Verify email" invalid={Boolean(error)} pending={action.pending}
                    blocked={throttled.seconds > 0} onVerify={confirm} />
                <Button type="button" variant="outline" className="h-11 w-full" onClick={resend}
                    disabled={action.pending || cooldown.seconds > 0 || throttled.seconds > 0}>
                    {cooldown.seconds > 0 ? "Resend in " + cooldown.seconds + "s" : "Send verification code"}
                </Button>
            </div>
        </AuthLayout>
    )
}

export function EmailVerificationPage() {
    const version = useAuthStore((state) => state.sessionVersion)
    return <VerificationFlow key={version} />
}
