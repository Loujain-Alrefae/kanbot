import { Link } from "react-router"
import { useEmailVerification } from "../hooks/useEmailVerification"

export function EmailVerificationNotice() {
    const verification = useEmailVerification()
    if (!verification.data || verification.data.emailVerifiedAt) return null

    return (
        <aside aria-label="Email verification" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b bg-muted/40 px-4 py-2.5 text-sm sm:px-6">
            <p className="text-muted-foreground">Verify your email to use shared projects and invitations.</p>
            <Link to="/verify-email" className="shrink-0 rounded-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2">
                Verify email
            </Link>
        </aside>
    )
}
