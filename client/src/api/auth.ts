import { api } from "./client"
import type { AuthResponse, LoginRequest, MeResponse } from "@/types/api"

export interface RegistrationProof {
    email: string
    authorization: string
    expiresInSeconds: number
}

type CompleteRegistration = Omit<RegistrationProof, "expiresInSeconds"> & {
    context: string
    name: string
    password: string
}

export interface EmailVerificationStatus {
    emailVerifiedAt: string | null
}

const anonymous = (signal: AbortSignal) => ({ signal, authenticated: false })

export const authApi = {
    login: (body: LoginRequest) => api.post<AuthResponse>("/auth/login", body, { authenticated: false }),
    me: (signal?: AbortSignal) => api.get<MeResponse>("/auth/me", signal),
    startRegistration: (email: string, context: string | undefined, signal: AbortSignal) =>
        api.post<{ context: string }>("/auth/registration/start", { email, context }, anonymous(signal)),
    confirmRegistration: (email: string, code: string, context: string, signal: AbortSignal) =>
        api.post<RegistrationProof>("/auth/registration/confirm", { email, code, context }, anonymous(signal)),
    completeRegistration: (body: CompleteRegistration, signal: AbortSignal) =>
        api.post<AuthResponse>("/auth/registration/complete", body, anonymous(signal)),
    emailVerification: (signal?: AbortSignal) =>
        api.get<EmailVerificationStatus>("/auth/email-verification", signal),
    resendEmailVerification: (signal: AbortSignal) =>
        api.post<void>("/auth/email-verification/resend", undefined, { signal }),
    confirmEmailVerification: (code: string, signal: AbortSignal) =>
        api.post<EmailVerificationStatus>("/auth/email-verification/confirm", { code }, { signal }),
}
