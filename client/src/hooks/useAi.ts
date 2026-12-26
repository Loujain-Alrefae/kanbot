import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useRequireProjectPermission } from "@/features/projects/useProjectPermissions"
import { aiApi } from "@/api/ai"
import type { ChatMessage, GenerateTodosRequest, PlanSprintRequest } from "@/types/api"

/** The API accepts 1 to 30 messages per chat request, the last one from the user. */
export const MAX_CHAT_MESSAGES = 30

/* Every AI mutation starts with this key, so "is any AI request running?" is one useIsMutating call. */
export const AI_MUTATION_KEY = ["ai"] as const

export const aiKeys = {
    status: ["ai-status"] as const,
}

/*
 * Asked once: the mode ("mock" or "ai") does not change while the app is open.
 * A failure is not shown to the user: the "Mock AI" badge just doesn't appear.
 */
export function useAiStatus() {
    return useQuery({
        queryKey: aiKeys.status,
        queryFn: ({ signal }) => aiApi.status(signal),
        staleTime: Infinity,
        gcTime: Infinity,
        retry: false,
        refetchOnWindowFocus: false,
    })
}

/* No onError in any of the hooks below: the screen that calls them shows the error itself, with "Try again". */

export function useChat(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    return useMutation({
        mutationKey: [...AI_MUTATION_KEY, projectId, "chat"],
        // Only the most recent messages are sent; the screen still shows the whole conversation.
        mutationFn: async ({ messages, standup }: { messages: ChatMessage[]; standup: boolean }) => {
            const permission = standup ? "aiStandup" : "aiChat"
            requirePermission(permission)
            const result = await aiApi.chat(projectId, messages.slice(-MAX_CHAT_MESSAGES), standup ? "standup" : undefined)
            requirePermission(permission)
            return result
        },
    })
}

export function useGenerateTodos(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    return useMutation({
        mutationKey: [...AI_MUTATION_KEY, projectId, "generate"],
        mutationFn: async (body: GenerateTodosRequest) => {
            requirePermission("aiGenerate")
            const response = await aiApi.generateTodos(projectId, body)
            requirePermission("aiGenerate")
            return response
        },
    })
}

export function usePlanSprint(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    return useMutation({
        mutationKey: [...AI_MUTATION_KEY, projectId, "plan"],
        mutationFn: async (body: PlanSprintRequest) => {
            requirePermission("aiPlan")
            const response = await aiApi.planSprint(projectId, body)
            requirePermission("aiPlan")
            return response
        },
    })
}

export function useSprintSummary(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    const queryClient = useQueryClient()
    return useMutation({
        mutationKey: [...AI_MUTATION_KEY, projectId, "summary"],
        mutationFn: async (sprintId: string) => {
            requirePermission("aiSummary")
            const response = await aiApi.summarize(sprintId)
            requirePermission("aiSummary")
            return response
        },
        // The server saved the summary on the sprint: refresh every sprint query so it shows up.
        onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sprints"] }),
    })
}