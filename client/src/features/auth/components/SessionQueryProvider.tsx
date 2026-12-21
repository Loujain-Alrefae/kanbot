import { useEffect, useState, type ReactNode } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { createQueryClient } from "@/lib/queryClient"
import { useAuthStore } from "@/store/auth.store"

function SessionQueries({ children }: { children: ReactNode }) {
    const [client] = useState(createQueryClient)
    useEffect(() => useAuthStore.subscribe((state, previous) => {
        if (state.sessionVersion === previous.sessionVersion) return
        void client.cancelQueries()
        client.clear()
    }), [client])
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

export function SessionQueryProvider({ children }: { children: ReactNode }) {
    const version = useAuthStore((state) => state.sessionVersion)
    return <SessionQueries key={version}>{children}</SessionQueries>
}