import type { QueryClient, QueryKey } from "@tanstack/react-query"
import { projectKeys } from "@/api/projects"
import type { ProjectListEntry } from "@/types/api"
import { clearProjectChat } from "@/features/ai/lib/chatStorage"

const projectQueries = new Set(["projects", "todos", "todo", "sprints", "members", "invitations"])

export function isProjectQuery(key: QueryKey, projectId: string) {
    return projectQueries.has(String(key[0])) && key[1] === projectId
}

export function forgetProject(cache: QueryClient, projectId: string, userId: string | undefined) {
    const filters = { predicate: ({ queryKey }: { queryKey: QueryKey }) => isProjectQuery(queryKey, projectId) }
    void cache.cancelQueries(filters)
    cache.removeQueries(filters)
    clearProjectAi(cache, projectId)
    clearProjectChat(projectId, userId)
}

export function removeProjectAccess(cache: QueryClient, projectId: string, userId: string | undefined) {
    forgetProject(cache, projectId, userId)
    const list = { queryKey: projectKeys.all, exact: true }
    void cache.cancelQueries(list)
    cache.setQueryData<ProjectListEntry[]>(projectKeys.all, (items) => items?.filter(({ id }) => id !== projectId))
    void cache.invalidateQueries(list)
}

export function clearProjectAi(cache: QueryClient, projectId: string) {
    const mutations = cache.getMutationCache()
    for (const mutation of mutations.findAll({ mutationKey: ["ai", projectId] })) mutations.remove(mutation)
}
