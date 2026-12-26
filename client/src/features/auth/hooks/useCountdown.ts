import { useEffect, useState } from "react"

export const resendCooldownMs = 60_000

export function useCountdown() {
    const [clock, setClock] = useState({ deadline: 0, now: 0 })

    useEffect(() => {
        if (!clock.deadline) return
        const timer = window.setInterval(() => {
            const now = Date.now()
            if (now >= clock.deadline) window.clearInterval(timer)
            setClock({ deadline: clock.deadline, now })
        }, 250)
        return () => window.clearInterval(timer)
    }, [clock.deadline])

    return {
        seconds: Math.max(0, Math.ceil((clock.deadline - clock.now) / 1000)),
        wait(ms: number) {
            const now = Date.now()
            setClock({ now, deadline: now + ms })
        },
    }
}
