import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { useRequireProjectPermission } from "@/features/projects/useProjectPermissions"
import { todosApi } from "@/api/todos"
import type {CreateTodoRequest, MoveTodoRequest, SprintBoardResponse, Todo, TodoPriority, TodoType, UpdateTodoRequest} from "@/types/api"
import { useInvalidateWork } from "./useInvalidateWork"
import { TODO_STATUSES} from "@/types/api"
import { MOVE_MUTATION_KEY, MOVE_SCOPE } from "./useOptimisticMove"

export interface BacklogFilters {
    assignee?: string
    search?: string
    priority?: TodoPriority
    type?: TodoType
}

export const todoKeys = {
    /** Every todo of the project, unfiltered: feeds the planned-sprint sections and move targets. */
    all: (projectId: string) => ["todos", projectId, "all"] as const,
    /** Backlog only, with the search and filters applied. */
    backlog: (projectId: string, filters: BacklogFilters) => ["todos", projectId, "backlog", filters] as const,
    /** One todo (details dialog). */
    detail: (projectId: string, id: string | null) => ["todo", projectId, id] as const,
}

export function useAllTodos(projectId: string | undefined) {
    return useQuery({
        queryKey: todoKeys.all(projectId ?? ""),
        queryFn: ({ signal }) => todosApi.list(projectId as string, {}, signal),
        enabled: Boolean(projectId),
    })
}

export function useBacklogTodos(projectId: string | undefined, filters: BacklogFilters) {
    return useQuery({
        queryKey: todoKeys.backlog(projectId ?? "", filters),
        queryFn: ({ signal }) => todosApi.list(projectId as string, { sprintId: "backlog", ...filters }, signal),
        enabled: Boolean(projectId),
        // Keep the old list on screen only while the filters change inside the SAME project,
        // so typing does not flash skeletons but switching projects never shows another project's todos.
        placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === projectId ? previous : undefined),
    })
}

/* Single todo for the details dialog. Starts from a cached copy (the backlog lists or any cached board),
   so it opens instantly, then refetches. */
export function useTodo(id: string | null, projectId: string | undefined) {
    const queryClient = useQueryClient()
    return useQuery({
        queryKey: todoKeys.detail(projectId ?? "", id),
        queryFn: ({ signal }) => todosApi.get(id ?? "", signal).then((todo) => {
            if (todo.projectId !== projectId) throw new Error("Todo does not belong to this project.")
            return todo
        }),
        enabled: Boolean(id && projectId),
        initialData: () => {
        if (!projectId) return undefined

        const fromList = queryClient.getQueryData<Todo[]>(todoKeys.all(projectId))?.find((t) => t.id === id)
        if (fromList) return fromList

        for (const [, board] of queryClient.getQueriesData<SprintBoardResponse>({ queryKey: ["sprints", projectId, "board"] })) {
            const found = board ? TODO_STATUSES.flatMap((status) => board.columns[status]).find((t) => t.id === id) : undefined
            if (found) return found
        }
        return undefined
        },
    })
}

/* No onError on create/update: the forms show field errors themselves.
   Any caller using mutateAsync must wrap it in try/catch (no unhandled rejections, NFR-2). */
export function useCreateTodo(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: (body: CreateTodoRequest) => { requirePermission("editTodo"); return todosApi.create(projectId, body) },
        onSuccess: () => {
        // Fixed id: creating several todos in a row replaces the toast instead of stacking them.
        toast.success("Todo created", { id: "todo-created" })
        return invalidate()
        },
    })
}

/* No onError: the AI dialog that calls this shows the error itself. */
export function useBulkCreateTodos(projectId: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: (todos: CreateTodoRequest[]) => { requirePermission("editTodo"); return todosApi.createBulk(projectId, todos) },
        onSuccess: (created) => {
        toast.success(`${created.length} ${created.length === 1 ? "todo" : "todos"} added to the backlog`)
        return invalidate()
        },
    })
}

export function useUpdateTodo() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: ({ id, body }: { id: string; body: UpdateTodoRequest }) => { requirePermission("editTodo"); return todosApi.update(id, body) },
        onSuccess: () => {
        toast.success("Todo updated")
        return invalidate()
        },
    })
}

export function useDeleteTodo() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationFn: (id: string) => { requirePermission("deleteTodo"); return todosApi.remove(id) },
        onSuccess: () => {
        toast.success("Todo deleted")
        return invalidate()
        },
        onError: (err) => toast.error(err.message),
    })
}

/* No success toast here: the caller knows what was moved where ("Moved to Sprint 4"). */
export function useMoveTodo() {
    const requirePermission = useRequireProjectPermission()
    const invalidate = useInvalidateWork()
    return useMutation({
        mutationKey: MOVE_MUTATION_KEY,
        scope: MOVE_SCOPE,
        mutationFn: ({ id, body }: { id: string; body: MoveTodoRequest }) => { requirePermission("editTodo"); return todosApi.move(id, body) },
        onSuccess: () => invalidate(),
        onError: (err) => toast.error(err.message),
    })
}