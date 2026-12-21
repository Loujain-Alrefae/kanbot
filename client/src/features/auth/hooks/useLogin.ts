import { useMutation } from "@tanstack/react-query"
import { authApi } from "@/api/auth"
import { useAuthStore } from "@/store/auth.store"
import type { LoginRequest } from "@/types/api"

export function useLogin(destination: string) {
    return useMutation({
        retry: false,
        mutationFn: async (body: LoginRequest) => {
            const version = useAuthStore.getState().sessionVersion
            const session = await authApi.login(body)
            const current = useAuthStore.getState()
            if (current.sessionVersion !== version) return false
            current.setSession(session.token, session.user, destination)
            return true
        },
    })
}