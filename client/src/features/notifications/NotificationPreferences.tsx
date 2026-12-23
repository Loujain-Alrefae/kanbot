import { useEffect, useRef } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ApiError, api } from "@/api/client"
import { Button } from "@/components/ui/button"
import { useAuthStore } from "@/store/auth.store"

const labels = {
    task_assigned: "Task assignment emails",
    task_due_soon: "Task due soon emails",
    task_overdue: "Task overdue emails",
    sprint_ending_soon: "Sprint ending soon emails",
}
type Preferences = Record<keyof typeof labels, boolean>
type Response = { preferences: Preferences }
const path = "/me/notification-preferences"

export function NotificationPreferences({ version, focusRequest }: { version: number; focusRequest?: string | number }) {
    const section = useRef<HTMLElement>(null)
    const cache = useQueryClient()
    const key = ["notification-preferences", version]
    const preferences = useQuery({ queryKey: key, queryFn: ({ signal }) => api.get<Response>(path, signal), retry: false })
    const save = useMutation({
        mutationFn: (patch: Partial<Preferences>) => api.patch<Response>(path, patch),
        retry: false,
        onSettled: async (data) => {
            if (useAuthStore.getState().sessionVersion !== version) return
            await cache.cancelQueries({ queryKey: key })
            if (useAuthStore.getState().sessionVersion !== version) return
            if (data) cache.setQueryData(key, data)
            await cache.invalidateQueries({ queryKey: key })
        },
    })
    const unavailable = preferences.error instanceof ApiError && preferences.error.status === 404
    useEffect(() => {
        const target = section.current
        if (!focusRequest || unavailable || preferences.isPending || !target) return
        const frame = requestAnimationFrame(() => {
            const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
            target.focus({ preventScroll: true })
            target.scrollIntoView({ block: "start", behavior: reduceMotion ? "instant" : "smooth" })
            target.setAttribute("data-highlighted", "")
        })
        const timeout = window.setTimeout(() => target.removeAttribute("data-highlighted"), 2000)
        return () => {
            cancelAnimationFrame(frame)
            window.clearTimeout(timeout)
            target.removeAttribute("data-highlighted")
        }
    }, [focusRequest, preferences.isPending, unavailable])
    if (unavailable) return null
    return <section ref={section} tabIndex={-1} aria-labelledby="email-preferences"
        className="scroll-mt-20 space-y-3 rounded-xl border p-4 outline-none data-highlighted:ring-2 data-highlighted:ring-primary/40 motion-safe:transition-shadow sm:p-5">
        <h2 id="email-preferences" className="text-lg font-semibold">Notification emails</h2>
        <p className="text-sm text-muted-foreground">These switches control optional email. In-app notifications stay enabled.</p>
        {preferences.isPending ? <p role="status">Loading preferences...</p> : preferences.isError ?
            <Button variant="outline" onClick={() => { void preferences.refetch() }}>Could not load preferences. Retry</Button> :
            (Object.keys(labels) as (keyof Preferences)[]).map((field) =>
                <label key={field} className="flex items-center justify-between gap-3 text-sm">
                    {labels[field]}
                    <input type="checkbox" role="switch" className="size-5 shrink-0 accent-primary"
                        checked={preferences.data.preferences[field]} disabled={save.isPending}
                        onChange={(event) => save.mutate({ [field]: event.currentTarget.checked })} />
                </label>)}
        {save.isPending && <p role="status">Saving...</p>}
        {save.isError && <p role="alert">Could not confirm the change. Review the current preference before retrying.</p>}
    </section>
}
