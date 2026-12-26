import { useQuery } from "@tanstack/react-query"
import { authApi } from "@/api/auth"
import { useAuthStore } from "@/store/auth.store"

export const emailVerificationKey = (version: number) => ["auth", "email-verification", version] as const

export function useEmailVerification() {
    const signedIn = useAuthStore((s) => Boolean(s.token))
    const version = useAuthStore((s) => s.sessionVersion)

    return useQuery({
        queryKey: emailVerificationKey(version),
        queryFn: ({ signal }) => authApi.emailVerification(signal),
        enabled: signedIn,
        retry: false,
        staleTime: 60_000,
    })
}
