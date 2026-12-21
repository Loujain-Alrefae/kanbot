import { useEffect, useRef, useState } from "react"
import { useAuthStore } from "@/store/auth.store"

export function useAuthAction() {
    const [pending, setPending] = useState(false)
    const active = useRef<AbortController | null>(null)

    useEffect(() => () => {
        active.current?.abort()
        active.current = null
    }, [])

    function run<T>(
        operation: (signal: AbortSignal) => Promise<T>,
        success: (value: T) => void,
        failure: (error: unknown) => void,
    ) {
        if (active.current) return
        const controller = new AbortController()
        const version = useAuthStore.getState().sessionVersion
        active.current = controller
        setPending(true)

        const isCurrent = () => !controller.signal.aborted && active.current === controller
            && useAuthStore.getState().sessionVersion === version

        void (async () => {
            try {
                const value = await operation(controller.signal)
                if (isCurrent()) success(value)
            } catch (error) {
                if (isCurrent()) failure(error)
            } finally {
                if (active.current === controller) {
                    active.current = null
                    setPending(false)
                }
            }
        })()
    }

    return { pending, run }
}
