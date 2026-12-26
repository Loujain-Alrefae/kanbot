import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { QueryClient, QueryKey } from "@tanstack/react-query"
import { useAuthStore } from "@/store/auth.store"
import { toast } from "sonner"
import { useRequireProjectPermission } from "@/features/projects/useProjectPermissions"
import { todosApi } from "@/api/todos"
import { MoveCancelled, MoveProjection, TodoMoveQueue } from "@/lib/todoMoveQueue"
import type { MoveTodoRequest } from "@/types/api"
import { useInvalidateWork } from "./useInvalidateWork"

export interface MoveVariables {
    id: string
    body: MoveTodoRequest
}

export const MOVE_MUTATION_KEY = ["move-todo"] as const

interface OptimisticMove<TCache> {
    queryKey: QueryKey
    apply: (cache: TCache, move: MoveVariables) => TCache
}

interface OptimisticMoveOptions<TCache> extends OptimisticMove<TCache> {
    failureMessage: string
}

const queues = new WeakMap<QueryClient, { version: number; queue: TodoMoveQueue }>()
const projections = new WeakMap<object, { view: MoveProjection<unknown>; published: unknown }>()

function projectMove<TCache>(client: QueryClient, options: OptimisticMove<TCache>,
    move: MoveVariables, version: number) {
    const { queryKey, apply } = options
    // Cancel first so the previous fetch cannot overwrite the new projection.
    void client.cancelQueries({ queryKey, exact: true })
    const query = client.getQueryCache().find({ queryKey, exact: true })
    const current = client.getQueryData<TCache>(queryKey)
    if (!query || current === undefined) return () => {}

    let state = projections.get(query)
    if (!state || state.published !== current) {
        state = { view: new MoveProjection<unknown>(current), published: current }
        projections.set(query, state)
    }
    const projection = state
    const finish = projection.view.add(move.id, (data) => apply(data as TCache, move))
    projection.published = client.setQueryData(queryKey, projection.view.current)

    return (failed: boolean) => {
        finish(failed)
        if (useAuthStore.getState().sessionVersion !== version ||
            query !== client.getQueryCache().find({ queryKey, exact: true }) ||
            projections.get(query) !== projection) return
        if (failed && client.getQueryData(queryKey) === projection.published) {
            projection.published = client.setQueryData(queryKey, projection.view.current)
        }
        if (projection.view.idle) projections.delete(query)
    }
}

export function useQueuedTodoMove() {
    const client = useQueryClient()
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    const version = useAuthStore((state) => state.sessionVersion)

    function queueForSession() {
        if (useAuthStore.getState().sessionVersion !== version) throw new MoveCancelled()
        const current = queues.get(client)
        if (current?.version === version) return current.queue
        const queue = new TodoMoveQueue()
        queues.set(client, { version, queue })
        return queue
    }

    return {
        isSynchronizing: (id: string) => queues.get(client)?.version === version &&
            Boolean(queues.get(client)?.queue.isSynchronizing(id)),
        run<TCache>(move: MoveVariables, optimistic?: OptimisticMove<TCache>, projectId?: string) {
            const queue = queueForSession()
            requirePermission("editTodo", projectId)
            return queue.run(move.id, () => {
                if (useAuthStore.getState().sessionVersion !== version) throw new MoveCancelled()
                requirePermission("editTodo", projectId)
                return todosApi.move(move.id, move.body)
            }, async () => {
                if (useAuthStore.getState().sessionVersion === version) await invalidate()
            }, optimistic && (() => projectMove(client, optimistic, move, version)))
        },
    }
}

export function useOptimisticMove<TCache>(options: OptimisticMoveOptions<TCache>) {
    const queue = useQueuedTodoMove()
    const version = useAuthStore((state) => state.sessionVersion)
    const mutation = useMutation({
        mutationKey: MOVE_MUTATION_KEY,
        mutationFn: (move: MoveVariables) => queue.run(move, options),
        onError: (error) => {
            if (error instanceof MoveCancelled || useAuthStore.getState().sessionVersion !== version) return
            toast.error(options.failureMessage, { description: error.message })
        },
    })

    return {
        ...mutation,
        mutate(move: MoveVariables, callbacks?: { onSuccess: () => void }) {
            // Per-call mutation observer callbacks are dropped when a newer call replaces them.
            void mutation.mutateAsync(move).then(() => {
                if (useAuthStore.getState().sessionVersion === version) callbacks?.onSuccess()
            }, () => {})
        },
        canSchedule(id: string) {
            if (!queue.isSynchronizing(id)) return true
            toast.info("Wait for the task to refresh before moving it again.")
            return false
        },
    }
}
