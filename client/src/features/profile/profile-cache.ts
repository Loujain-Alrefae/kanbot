import type { QueryClient } from "@tanstack/react-query"
import { profileKey } from "@/api/profile"
import { useAuthStore } from "@/store/auth.store"
import type { ProjectMemberView, UserProfile } from "@/types/api"

const membersPrefix = ["members"] as const

function cachedRosterKeys(cache: QueryClient, userId: string) {
    return cache.getQueriesData<ProjectMemberView[]>({ queryKey: membersPrefix })
        .filter(([, roster]) => roster?.some((member) => member.userId === userId))
        .map(([key]) => key)
}

export async function cancelProfileReads(cache: QueryClient, version: number, userId: string) {
    await Promise.all([
        cache.cancelQueries({ queryKey: profileKey(version), exact: true }),
        cache.cancelQueries({ queryKey: ["auth", "me", version], exact: true }),
        ...cachedRosterKeys(cache, userId).map((queryKey) => cache.cancelQueries({ queryKey, exact: true })),
    ])
}

export function publishProfile(cache: QueryClient, version: number, profile: UserProfile) {
    const session = useAuthStore.getState()
    if (!session.token || session.sessionVersion !== version || session.user?.id !== profile.id) return false
    const { id, name, email, createdAt } = profile
    cache.setQueryData(profileKey(version), profile)
    const user = { id, name, email, createdAt }
    cache.setQueryData(["auth", "me", version], { user })
    session.setUser(user)
    for (const queryKey of cachedRosterKeys(cache, id)) {
        cache.setQueryData<ProjectMemberView[]>(queryKey,
            (roster) => roster?.map((row) => row.userId === id ? { ...row, name } : row))
    }
    void Promise.all([
        cache.invalidateQueries({ queryKey: ['todos'] }),
        cache.invalidateQueries({ queryKey: ['todo'] }),
        cache.invalidateQueries({ queryKey: ['sprints'] }),
    ])
    return true
}
