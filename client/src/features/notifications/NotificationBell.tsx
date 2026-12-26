import { useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Bell, Settings } from "lucide-react"
import { useLocation, useNavigate } from "react-router"
import { ApiError, api } from "@/api/client"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { receivedRoute } from "@/features/invitations/link"
import { useAuthStore } from "@/store/auth.store"
import { notificationPreferencesTarget } from "./preferences-navigation"

type Notice = {
    id: string; type: string; title: string; message: string; createdAt: string; readAt: string | null
    projectId?: string; todoId?: string; sprintId?: string
}
type Page = { notifications: Notice[]; nextCursor: string | null }
const base = "/me/notifications"

export function NotificationBell({ triggerContainer }: { triggerContainer: HTMLElement | null }) {
    const version = useAuthStore((state) => state.sessionVersion)
    return <NotificationPanel key={version} version={version} triggerContainer={triggerContainer} />
}

function NotificationPanel({ version, triggerContainer }: { version: number; triggerContainer: HTMLElement | null }) {
    const [open, setOpen] = useState(false)
    const openingPreferences = useRef(false)
    const cache = useQueryClient()
    const navigate = useNavigate()
    const { pathname } = useLocation()
    const key = ["notifications", version]
    const unread = useQuery({
        queryKey: [...key, "count"],
        queryFn: ({ signal }) => api.get<{ count: number }>(base + "/unread-count", signal),
        refetchInterval: 60_000, refetchIntervalInBackground: false, refetchOnWindowFocus: "always", retry: false,
    })
    const feed = useInfiniteQuery({
        queryKey: [...key, "feed"],
        queryFn: ({ pageParam, signal }) => api.get<Page>(base + (pageParam ? "?cursor=" + encodeURIComponent(pageParam) : ""), signal),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
        enabled: open, refetchOnWindowFocus: "always", refetchInterval: open ? 60_000 : false,
        refetchIntervalInBackground: false, retry: false,
    })
    const read = useMutation({
        mutationFn: (id: string | null) => id ? api.patch<void>(base + "/" + encodeURIComponent(id) + "/read") : api.post<void>(base + "/read-all"),
        retry: false,
        onSettled: async () => {
            if (useAuthStore.getState().sessionVersion === version) await cache.invalidateQueries({ queryKey: key })
        },
    })
    if (unread.error instanceof ApiError && unread.error.status === 404) return null
    const entries = (!feed.isError || feed.isFetchNextPageError ? feed.data : undefined)?.pages.flatMap((page) => page.notifications) ?? []

    return <Dialog open={open} onOpenChangeComplete={(value) => {
        if (value || !openingPreferences.current) return
        openingPreferences.current = false
        if (pathname === "/profile") {
            window.dispatchEvent(new Event(notificationPreferencesTarget))
        } else {
            void navigate("/profile", { state: { focus: notificationPreferencesTarget } })
        }
    }} onOpenChange={(value) => {
        setOpen(value)
        if (value) {
            void unread.refetch()
            void feed.refetch()
        }
    }}>
        {triggerContainer && createPortal(<DialogTrigger render={<Button variant="outline" size="icon" />} data-slot="button"
            aria-label="Notifications" className="relative size-10 active:translate-y-px">
            <Bell className="size-5" aria-hidden="true" />
            {!!unread.data?.count && <span className="absolute -end-2 -top-2 rounded-full bg-primary px-1 text-xs text-primary-foreground">
                {unread.data.count > 99 ? "99+" : unread.data.count}
            </span>}
        </DialogTrigger>, triggerContainer)}
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
            <DialogHeader>
                <DialogTitle>Notifications</DialogTitle>
                <DialogDescription>Task, sprint and invitation updates</DialogDescription>
            </DialogHeader>
            <div className="flex items-center justify-between gap-2">
                <Button variant="outline" disabled={!unread.data?.count || read.isPending} onClick={() => read.mutate(null)}>Mark all as read</Button>
                <Button type="button" variant="outline" size="icon" aria-label="Notification settings" title="Notification settings"
                    onClick={() => {
                        openingPreferences.current = true
                        setOpen(false)
                    }}>
                    <Settings aria-hidden="true" />
                </Button>
            </div>
            {read.isError && <p role="alert">Could not confirm the read status.</p>}
            {feed.isPending ? <p role="status">Loading notifications...</p> : feed.isError && !feed.isFetchNextPageError ?
                <Button variant="outline" onClick={() => { void feed.refetch() }}>Could not load notifications. Retry</Button> :
                entries.length === 0 ? <p>No notifications yet.</p> :
                <ul className="space-y-2">{entries.map((entry) => {
                    const path = entry.type === "project_invitation" ? receivedRoute : entry.projectId &&
                        (entry.todoId ? "/projects/" + encodeURIComponent(entry.projectId) + "/backlog?task=" + encodeURIComponent(entry.todoId) :
                            entry.sprintId ? "/projects/" + encodeURIComponent(entry.projectId) + "/sprints/" + encodeURIComponent(entry.sprintId) : undefined)
                    return <li key={entry.id} className={"space-y-1 rounded-lg border p-3 " + (entry.readAt ? "" : "border-primary/50 bg-muted")}>
                        <button type="button" className="block w-full text-start font-semibold wrap-anywhere" disabled={!path || read.isPending}
                            onClick={async () => {
                                try {
                                    if (!entry.readAt) await read.mutateAsync(entry.id)
                                    if (path && useAuthStore.getState().sessionVersion === version) {
                                        setOpen(false)
                                        void navigate(path)
                                    }
                                } catch { /* The mutation state reports the failed read. */ }
                            }}>{entry.title}</button>
                        <p className="text-sm wrap-anywhere">{entry.message}</p>
                        <time className="text-xs text-muted-foreground" dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                        {!entry.readAt && <Button variant="ghost" size="sm" disabled={read.isPending} onClick={() => read.mutate(entry.id)}>Mark as read</Button>}
                    </li>
                })}</ul>}
            {feed.hasNextPage && <Button variant="outline" disabled={feed.isFetching} onClick={() => { void feed.fetchNextPage() }}>
                {feed.isFetchNextPageError ? "Retry loading more" : "Load more"}
            </Button>}
        </DialogContent>
    </Dialog>
}
