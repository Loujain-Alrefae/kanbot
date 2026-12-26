import { ApiError } from "@/api/client"

type Operation = "start" | "confirm" | "complete" | "resend" | "verify"
export type AuthFailure = { message: string; retryAfterMs?: number; restart?: true }

export function authFailure(error: unknown, operation: Operation): AuthFailure {
    const status = error instanceof ApiError ? error.status : 0
    if (status === 429) {
        return {
            message: "Too many requests. Wait before trying again.",
            retryAfterMs: error instanceof ApiError ? error.retryAfterMs ?? (operation === "resend" ? 60_000 : 15 * 60_000) : 60_000,
        }
    }

    const uncertain = status === 0 || status >= 500 || error instanceof ApiError && error.code === "COMMIT_UNKNOWN"
    if (operation === "complete") {
        return uncertain
            ? { message: "We couldn’t confirm whether your account was created. Try logging in before starting over.", restart: true }
            : { message: "This registration authorization is no longer usable. Log in or start registration again.", restart: true }
    }
    if (operation === "confirm") {
        return uncertain
            ? { message: "We couldn’t confirm the result. Request a fresh code to continue.", restart: true }
            : { message: "This code is incorrect or unavailable. You can try again if it is still active and has attempts left." }
    }
    if (operation === "verify") {
        if (status === 401) return { message: "Your session has expired. Log in and request a new code.", restart: true }
        return uncertain
            ? { message: "We couldn’t confirm the result. Check your verification status before requesting another code.", restart: true }
            : { message: "This code is incorrect, expired, used, out of attempts, or linked to a different session." }
    }
    if (status === 401) return { message: "Your session has expired. Log in again." }
    if (status === 403 || status === 404) return { message: "Email verification is unavailable right now." }
    if (uncertain) return { message: "We couldn’t confirm the request. Check your inbox or try again shortly." }
    return { message: "The request couldn’t be completed. Check your email address and try again." }
}
