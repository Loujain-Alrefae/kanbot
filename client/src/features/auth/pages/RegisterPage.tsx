import { useEffect, useState } from "react"
import { Link, useSearchParams } from "react-router"
import { authApi } from "@/api/auth"
import { Button } from "@/components/ui/button"
import { useAuthStore } from "@/store/auth.store"
import { AuthFeedback } from "../components/AuthFeedback"
import { AuthLayout } from "../components/AuthLayout"
import { OtpForm } from "../components/OtpForm"
import { RegisterForm } from "../components/RegisterForm"
import type { RegisterValues } from "../components/RegisterForm/config"
import { useAuthAction } from "../hooks/useAuthAction"
import { resendCooldownMs, useCountdown } from "../hooks/useCountdown"
import { authFailure } from "../lib/auth-feedback"
import { authLink, safeAuthDestination } from "../lib/destination"

type Draft = Pick<RegisterValues, "email" | "name" | "password">
type PendingDraft = Draft & { context: string }
type Permit = { authorization: string; expiresAt: number }
const neutral = "If this email is eligible, we’ll send a six-digit verification code."

export function RegisterPage() {
    const [params] = useSearchParams()
    const destination = safeAuthDestination(params.get("redirect"))
    const login = authLink("/login", destination)
    const [draft, setDraft] = useState<PendingDraft | null>(null)
    const [permit, setPermit] = useState<Permit | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [message, setMessage] = useState<string | null>(null)
    const [entryEmail, setEntryEmail] = useState("")
    const [otpRevision, setOtpRevision] = useState(0)
    const action = useAuthAction()
    const resend = useCountdown()
    const throttled = useCountdown()

    function restart(email = "") {
        setDraft(null)
        setPermit(null)
        setEntryEmail(email)
        setMessage(null)
    }

    useEffect(() => {
        if (!permit || action.pending) return
        const timer = window.setTimeout(() => {
            setDraft(null)
            setPermit(null)
            setMessage(null)
            setError("Your registration authorization has expired. Enter your details to start again.")
        }, Math.max(0, permit.expiresAt - Date.now()))
        return () => window.clearTimeout(timer)
    }, [permit, action.pending])

    function start(values: Draft) {
        if (throttled.seconds || (draft && resend.seconds)) return
        const { email, name, password } = values
        setError(null)
        action.run(async (signal) => {
            const result = await authApi.startRegistration(email, draft?.context, signal)
            if (!/^[A-Za-z0-9_-]{60}$/.test(result.context)) throw new Error("Invalid registration context")
            return result
        }, ({ context }) => {
            setDraft({ email, name, password, context })
            setMessage(neutral)
            resend.wait(resendCooldownMs)
        }, (reason) => {
            const failure = authFailure(reason, "start")
            setError(failure.message)
            if (failure.retryAfterMs) throttled.wait(failure.retryAfterMs)
        })
    }

    function verify(code?: string) {
        if (!draft || throttled.seconds || (!permit && !code)) return
        setError(null)
        setMessage(null)
        const version = useAuthStore.getState().sessionVersion
        let proof = permit
        let phase: "confirm" | "complete" = proof ? "complete" : "confirm"
        action.run(async (signal) => {
            if (!proof) {
                const result = await authApi.confirmRegistration(draft.email, code!, draft.context, signal)
                if (result.email !== draft.email || !/^[A-Za-z0-9_-]{43}$/.test(result.authorization) ||
                    !Number.isInteger(result.expiresInSeconds) || result.expiresInSeconds < 1 || result.expiresInSeconds > 600) {
                    throw new Error("Invalid registration proof response")
                }
                proof = { authorization: result.authorization, expiresAt: Date.now() + result.expiresInSeconds * 1000 }
            }
            phase = "complete"
            if (signal.aborted || useAuthStore.getState().sessionVersion !== version) throw new DOMException("Aborted", "AbortError")
            if (proof.expiresAt <= Date.now()) return null
            return authApi.completeRegistration({ email: draft.email, name: draft.name, password: draft.password,
                authorization: proof.authorization, context: draft.context }, signal)
        }, (session) => {
            restart()
            if (!session) {
                setError("Your registration authorization has expired. Enter your details to start again.")
                return
            }
            useAuthStore.getState().setSession(session.token, session.user, destination ?? "/projects")
        }, (reason) => {
            const failure = authFailure(reason, phase)
            if (failure.retryAfterMs) {
                throttled.wait(failure.retryAfterMs)
                if (proof && proof.expiresAt > Date.now()) setPermit(proof)
            }
            if (failure.restart) restart(draft.email)
            setOtpRevision((value) => value + 1)
            setError(failure.message)
        })
    }

    if (draft) return (
        <AuthLayout focusHeading={Boolean(permit)} title={permit ? "Email verified" : "Verify your email"}
            subtitle={permit ? "Finish creating your account when the wait ends." : "Enter the six-digit code sent to your email."}
            footer={<Link to={login} className="font-medium text-foreground underline underline-offset-4">Back to login</Link>}>
            <div className="space-y-4">
                <p className="break-all text-center text-sm font-medium">{draft.email}</p>
                <div className="min-h-16 sm:min-h-12"><AuthFeedback error={error} status={message} /></div>
                {permit ? <Button className="h-11 w-full" disabled={action.pending || throttled.seconds > 0}
                    onClick={() => verify()}>{action.pending ? "Creating account…" : "Create account"}</Button> :
                    <OtpForm key={otpRevision} label="Verify & create account" invalid={Boolean(error)} pending={action.pending}
                        blocked={throttled.seconds > 0} onVerify={verify} />}
                {!permit && <Button type="button" className="h-11 w-full" variant="outline"
                    disabled={action.pending || resend.seconds > 0 || throttled.seconds > 0} onClick={() => start(draft)}>
                    {resend.seconds > 0 ? "Resend in " + resend.seconds + "s" : "Resend code"}
                </Button>}
                <Button type="button" variant="ghost" className="h-10 w-full" disabled={action.pending}
                    onClick={() => { restart(draft.email); setError(null) }}>Change email</Button>
            </div>
        </AuthLayout>
    )

    return (
        <AuthLayout title="Create your account" subtitle="Enter your details to request an email verification code."
            footer={<>Already have an account? <Link to={login} className="font-medium text-foreground underline underline-offset-4">Log in</Link></>}>
            <AuthFeedback error={error} />
            <RegisterForm email={entryEmail} pending={action.pending} blocked={throttled.seconds > 0} onSubmit={start} />
        </AuthLayout>
    )
}