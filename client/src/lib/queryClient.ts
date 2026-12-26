import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query"
import { clearProjectAi, forgetProject } from "@/lib/projectCache"
import { pruneProjectChats } from "@/features/ai/lib/chatStorage"
import { useAuthStore } from "@/store/auth.store"
import type { ProjectListEntry } from "@/types/api"
import { ApiError } from "@/api/client"

export function createQueryClient() {
    const version = useAuthStore.getState().sessionVersion
    let knownProjects = new Map<string, ProjectListEntry["role"]>()
    function refreshPermissions(error: unknown) {
        if (useAuthStore.getState().sessionVersion !== version) return
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
            void client.invalidateQueries({ queryKey: ["projects"], exact: true })
        }
    }

    const client = new QueryClient({
        mutationCache: new MutationCache({ onError: refreshPermissions }),
        queryCache: new QueryCache({
            onSuccess: (data, query) => {
                const session = useAuthStore.getState()
                if (session.sessionVersion !== version || query.queryKey.length !== 1 || query.queryKey[0] !== "projects") return
                const next = new Map((data as ProjectListEntry[]).map(({ id, role }) => [id, role]))
                for (const [id, role] of knownProjects) {
                    if (!next.has(id)) forgetProject(client, id, session.user?.id)
                    else if (role !== next.get(id)) clearProjectAi(client, id)
                }
                knownProjects = next
                if (session.user) pruneProjectChats(session.user.id, new Set(next.keys()))
            },
            onError: (error, query) => {
                if (["todo", "todos", "sprints", "members", "invitations"].includes(String(query.queryKey[0]))) refreshPermissions(error)
            },
        }),
        defaultOptions: {
            mutations: { retry: false },
            queries: {
                retry: (failureCount, error) => {
                    if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false
                    return failureCount < 1
                },
            },
        },
    })
    return client
}