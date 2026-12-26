import { AssigneeFilter } from '@/features/todos/components/Assignee'
import { useAuthStore } from '@/store/auth.store'
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { useMemo, useState } from "react"
import type { ReactNode } from "react"
import { useParams, useSearchParams } from "react-router"
import { ErrorState } from "@/components/ErrorState"
import { PageHeader } from "@/components/layout/PageHeader"
import { SprintDialog } from "@/features/sprints/components/SprintDialog"
import { TodoDetailsDialog } from "@/features/todos/components/TodoDetailsDialog"
import { useDebouncedValue } from "@/hooks/useDebouncedValue"
import { useSprints } from "@/hooks/useSprints"
import { useAllTodos, useBacklogTodos } from "@/hooks/useTodos"
import { summarizeTodos } from "@/lib/todo"
import { cn } from "@/lib/utils"
import { TODO_STATUSES } from "@/types/api"
import type { Sprint, Todo } from "@/types/api"
import { BacklogSection, BacklogSectionSkeleton } from "../components/BacklogSection"
import { BacklogToolbar } from "../components/BacklogToolbar"
import { SprintSection } from "../components/SprintSection"
import { EMPTY_FILTERS, hasActiveFilters, toApiFilters } from "../filters"
import type { FilterState } from "../filters"
import { StartSprintDialog } from "@/features/sprints/components/StartSprintDialog"

export function BacklogPage() {
    //throw new Error("test");
    const { projectId } = useParams()
    if (!projectId) return null // the route always has :projectId; this only narrows the type

  // key = projectId: switching projects remounts the view, so search, filters and dialogs start clean.
    return <BacklogView key={projectId} projectId={projectId} />
}

function BacklogView({ projectId }: { projectId: string }) {
    const { can } = useProjectPermissions(projectId)
    const actor = useAuthStore((state) => state.user?.id)
    const [assignee, setAssignee] = useState('')
    const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS)
    const [searchParams, setSearchParams] = useSearchParams()
    const selectedTodoId = searchParams.get("task")
    function setSelectedTodoId(id: string | null) {
        const next = new URLSearchParams(searchParams)
        if (id) next.set("task", id)
        else next.delete("task")
        setSearchParams(next, { replace: true })
    }
    // { sprint: null } = creating, { sprint } = editing, null = closed.
    const [sprintDialog, setSprintDialog] = useState<{ sprint: Sprint | null } | null>(null)
    const [startingSprint, setStartingSprint] = useState<Sprint | null>(null)

    // The input updates instantly; the request only follows 300ms after the last keystroke (NFR-6).
    const debouncedSearch = useDebouncedValue(filters.search, 300)
    const apiFilters = useMemo(
        () => toApiFilters({ search: debouncedSearch, priority: filters.priority, type: filters.type }),
        [debouncedSearch, filters.priority, filters.type],
    )
    const filtersActive = Boolean(assignee) || hasActiveFilters({ ...filters, search: debouncedSearch })

    // Day 4 (drag and drop): disable reordering while `filtersActive` is true, because a filtered list is not
    // the real order, and show the reason ("Clear filters to reorder").

    // Three independent queries: they all start together (no waterfall, NFR-6).
    const allTodos = useAllTodos(projectId)
    const backlog = useBacklogTodos(projectId, { ...apiFilters, assignee: assignee || undefined })
    const sprints = useSprints(projectId)

    const plannedSprints = useMemo(() => (sprints.data ?? []).filter((s) => s.status === "planned"), [sprints.data])
    const activeSprint = useMemo(() => (sprints.data ?? []).find((s) => s.status === "active"), [sprints.data])
    // Sprints a todo can be moved into (BL-7): planned and active. A completed sprint would answer 409.
    const moveTargets = useMemo(() => (sprints.data ?? []).filter((s) => s.status !== "completed"), [sprints.data])

    // Header totals = backlog + planned sprints, never filtered. Hidden while any of the data behind them failed,
    // so a stale cached number never sits next to an error.
    const planningTodos = useMemo(() => {
    if (allTodos.isError || sprints.isError || !allTodos.data || !sprints.data) return null
    const plannedIds = new Set(plannedSprints.map((s) => s.id))
    return allTodos.data.filter((t) => t.sprintId === null || plannedIds.has(t.sprintId))
    }, [allTodos.data, allTodos.isError, sprints.data, sprints.isError, plannedSprints])

    // Todos grouped by sprint, in board order (status column, then `order`).
    const todosBySprint = useMemo(() => {
        const groups = new Map<string, Todo[]>()
        for (const todo of allTodos.data ?? []) {
        if (todo.sprintId === null) continue
        const list = groups.get(todo.sprintId) ?? []
        list.push(todo)
        groups.set(todo.sprintId, list)
        }
        for (const list of groups.values()) {
        list.sort((a, b) => TODO_STATUSES.indexOf(a.status) - TODO_STATUSES.indexOf(b.status) || a.order - b.order)
        }
        return groups
    }, [allTodos.data])

    function updateFilters(patch: Partial<FilterState>) {
        setFilters((current) => ({ ...current, ...patch }))
    }

    // One retry for everything the page loads.
    function retryAll() {
    void backlog.refetch()
    void sprints.refetch()
    void allTodos.refetch()
    }

    function handleOpenTodo(todo: Todo) {
        setSelectedTodoId(todo.id)
    }

    // Order matters: check the error BEFORE the data, so stale cached data is never shown after a failure.
    let content: ReactNode
    if (backlog.isPending) {
        content = <BacklogSectionSkeleton />
    } else if (backlog.isError) {
        content = <ErrorState message={backlog.error.message} onRetry={() => retryAll()} />
    } else {
        content = (
        <BacklogSection
            projectId={projectId}
            todos={backlog.data}
            moveTargets={moveTargets}
            onOpenTodo={handleOpenTodo}
            filtersActive={filtersActive}
            onClearFilters={() => { setFilters(EMPTY_FILTERS); setAssignee('') }}
        />
        )
    }

    let sprintSections: ReactNode = null
    const sprintsError = sprints.error ?? allTodos.error
    if (sprintsError) {
    // If the backlog failed too, the single ErrorState below already says it (the server is probably down),
    // and its "Try again" reloads everything. A second box would only repeat the same message.
    if (!backlog.isError) {
        sprintSections = (
        <ErrorState
            message={sprintsError.message}
            onRetry={() => {
            void sprints.refetch()
            void allTodos.refetch()
            }}
        />
    )}
    } else if (sprints.data && allTodos.data) {
        sprintSections = plannedSprints.map((sprint) => (
        <SprintSection
            key={sprint.id}
            sprint={sprint}
            allTodos={todosBySprint.get(sprint.id)}
            todos={(todosBySprint.get(sprint.id) ?? []).filter((todo) => !assignee ||
                (assignee === 'unassigned' ? todo.assignee === null : Boolean(todo.assignee && todo.assignee.id === (assignee === 'me' ? actor : assignee))))}
            moveTargets={moveTargets}
            activeSprint={activeSprint}
            onOpenTodo={handleOpenTodo}
            onEdit={(target) => setSprintDialog({ sprint: target })}
            onStart={setStartingSprint}
        />
        ))
    }

    return (
        <>
        <PageHeader title="Backlog" meta={planningTodos ? summarizeTodos(planningTodos) : undefined} />
        <div className="space-y-4 p-4 sm:p-6">
            {/* Outside the loading switch: the search box must keep its focus while results reload. */}
            <BacklogToolbar
            filters={filters}
            onChange={updateFilters}
            onClear={() => setFilters(EMPTY_FILTERS)}
            onCreateSprint={() => setSprintDialog({ sprint: null })}
            />

            <AssigneeFilter projectId={projectId} value={assignee} onChange={setAssignee} />
            {sprintSections}

            {/* While a new search loads, the previous list stays visible but dimmed. */}
            <div
            aria-busy={backlog.isPlaceholderData}
            className={cn("transition-opacity", backlog.isPlaceholderData && "opacity-60")}
            >
            {content}
            </div>
        </div>

        {selectedTodoId && (
            <TodoDetailsDialog projectId={projectId} todoId={selectedTodoId} onClose={() => setSelectedTodoId(null)} />
        )}
        {sprintDialog && can("sprint") && (
            <SprintDialog projectId={projectId} sprint={sprintDialog.sprint} onClose={() => setSprintDialog(null)} />
        )}
        {startingSprint && can("sprint") && (
            <StartSprintDialog
                projectId={projectId}
                sprint={startingSprint}
                activeSprint={activeSprint}
                onClose={() => setStartingSprint(null)}
            />
            )}
        </>
    )
}