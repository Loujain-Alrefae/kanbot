import { useMutation, useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import { useRequireProjectPermission } from "@/features/projects/useProjectPermissions"
import { sprintsApi } from "@/api/sprints"
import type {
  CompleteSprintRequest,
  CreateSprintRequest,
  StartSprintRequest,
  UpdateSprintRequest,
} from "@/types/api"
import { useInvalidateWork } from "./useInvalidateWork"

export const sprintKeys = {
    list: (projectId: string) => ["sprints", projectId] as const,
    /* Starts with ["sprints"], so the shared invalidation after any todo/sprint change refreshes the board too. */
    board: (projectId: string, sprintId: string) => ["sprints", projectId, "board", sprintId] as const,
}

export function useSprints(projectId: string | undefined) {
    return useQuery({
        queryKey: sprintKeys.list(projectId ?? ""),
        queryFn: ({ signal }) => sprintsApi.list(projectId as string, signal),
        enabled: Boolean(projectId),
    })
}

/*
 * The project's active sprint, read from the SAME cached list as useSprints (same key, so no extra request).
 * data: undefined = still loading, null = there is no active sprint, Sprint = the active one.
 */
export function useActiveSprint(projectId: string | undefined) {
    return useQuery({
        queryKey: sprintKeys.list(projectId ?? ""),
        queryFn: ({ signal }) => sprintsApi.list(projectId as string, signal),
        enabled: Boolean(projectId),
        select: (sprints) => sprints.find((sprint) => sprint.status === "active") ?? null,
    })
    }

/* The board of one sprint. The id comes from useActiveSprint, so this waits for it (one unavoidable hop). */
export function useSprintBoard(projectId: string, sprintId: string | undefined, assignee = '') {
    return useQuery({
        queryKey: assignee ? [...sprintKeys.board(projectId, sprintId ?? ''), assignee] : sprintKeys.board(projectId, sprintId ?? ''),
        queryFn: ({ signal }) => sprintsApi.board(sprintId as string, signal, assignee),
        enabled: Boolean(sprintId),
    })
}

export function useCreateSprint(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: (body: CreateSprintRequest) => { requirePermission("sprint"); return sprintsApi.create(projectId, body) },
        onSuccess: () => {
        toast.success("Sprint created")
        return invalidate()
        },
    })
}

export function useUpdateSprint() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: ({ id, body }: { id: string; body: UpdateSprintRequest }) => { requirePermission("sprint"); return sprintsApi.update(id, body) },
        onSuccess: () => {
        toast.success("Sprint updated")
        return invalidate()
        },
    })
}

export function useDeleteSprint() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: (id: string) => { requirePermission("sprint"); return sprintsApi.remove(id) },
        onSuccess: () => {
        toast.success("Sprint deleted. Its todos are back in the backlog.")
        return invalidate()
        },
        onError: (err) => toast.error(err.message),
    })
}

/* No toast here: the page that starts the sprint shows it and navigates to the board. */
export function useStartSprint() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: ({ id, body }: { id: string; body?: StartSprintRequest }) => { requirePermission("sprint"); return sprintsApi.start(id, body) },
        onSuccess: () => invalidate(),
    })
}

/* No toast and no onError: the complete dialog knows the sprint name, shows server errors inside itself,
   and navigates after the fresh data has arrived (the promise returned here). */
export function useCompleteSprint() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: ({ id, body }: { id: string; body: CompleteSprintRequest }) => { requirePermission("sprint"); return sprintsApi.complete(id, body) },
        onSuccess: () => invalidate(),
    })
}

export const COMPLETE_SPRINT_KEY = ["complete-sprint"] as const
