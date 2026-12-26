import { toast } from "sonner"
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { useState } from "react"
import { DndContext, DragOverlay } from "@dnd-kit/core"
import { Button } from "@/components/ui/button"
import { AiButton } from "@/features/ai/components/AiButton"
import { CompleteSprintDialog } from "@/features/sprints/components/CompleteSprintDialog"
import { useAnnounceMove } from "@/hooks/useAnnounceMove"
import { blockedMoveMessage, boardTotals, canMoveBetween, locateInColumns } from "@/lib/board"
import { END_OF_LIST, STATUS_LABELS } from "@/lib/todo"
import { useAiUiStore } from "@/store/ai-ui.store"
import { TODO_STATUSES } from "@/types/api"
import type { SprintBoardResponse, Todo, TodoStatus } from "@/types/api"
import { useBoardDnd } from "../hooks/useBoardDnd"
import { useBoardMove } from "../hooks/useBoardMove"
import { BoardColumn } from "./BoardColumn"
import { SprintHeader } from "./SprintHeader"
import { TodoCardPreview } from "./TodoCardPreview"

interface SprintBoardProps {
    filtered?: boolean
    board: SprintBoardResponse
    onOpenTodo: (todo: Todo) => void
}

export function SprintBoard({ board, onOpenTodo, filtered }: SprintBoardProps) {
    const { can } = useProjectPermissions(board.sprint.projectId)
    const [completing, setCompleting] = useState(false)
    const openSummary = useAiUiStore((s) => s.openSummary)

    const moveTodo = useBoardMove(board.sprint.projectId, board.sprint.id)
    const announceMove = useAnnounceMove()

    function commitMove(todo: Todo, status: TodoStatus, position: number) {
        if (filtered || !can('editTodo') || !moveTodo.canSchedule(todo.id)) return false
        const from = locateInColumns(board.columns, todo.id)
        if (!from) return false
        if (!canMoveBetween(from.status, status)) {
            toast.info(blockedMoveMessage(todo, from.status))
            return false
        }

        moveTodo.mutate(
        { id: todo.id, body: { status, position } },
        {
            onSuccess: () => {
            const message =
                todo.status !== status ? `${todo.key} moved to ${STATUS_LABELS[status]}` : `${todo.key} reordered`
            announceMove(todo, { status: from.status, position: from.index }, message)
            },
        },
        )
        return true
    }

    function handleMenuMove(todo: Todo, status: TodoStatus) {
        if (todo.status !== status) commitMove(todo, status, END_OF_LIST)
    }

    const dnd = useBoardDnd({ columns: board.columns, onMove: commitMove })

        return (
        <>
        {/* Progress follows the cache (board.columns), not the drag copy: it must not change until the card is dropped. */}
        <SprintHeader
            sprint={board.sprint}
            totals={filtered ? { ...board.sprint.stats, unfinishedTodos: board.sprint.stats.totalTodos - board.sprint.stats.doneTodos } : boardTotals(board.columns)}
            actions={
            <>
                {can("read") && <AiButton onClick={openSummary}>{can("aiSummary") ? "Summarize" : "View summary"}</AiButton>}
                {!filtered && can("sprint") && <Button onClick={() => setCompleting(true)}>Complete sprint</Button>}
            </>
            }
        />

        {filtered && <p className="text-sm text-muted-foreground">Clear the assignee filter to reorder or complete the sprint.</p>}
        <DndContext {...dnd.contextProps}>
            <div
            role="region"
            aria-label="Sprint board"
            tabIndex={0}
            className="relative grid auto-cols-[minmax(16rem,1fr)] grid-flow-col gap-4 overflow-x-auto pb-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
            {TODO_STATUSES.map((status) => (
                <BoardColumn
                key={status}
                status={status}
                locked={filtered || !can('editTodo')}
                todos={dnd.columns[status]}
                onOpenTodo={onOpenTodo}
                onMoveTodo={handleMenuMove}
                />
            ))}
            </div>

            <DragOverlay>{dnd.activeTodo ? <TodoCardPreview todo={dnd.activeTodo} /> : null}</DragOverlay>
        </DndContext>

        {completing && can("sprint") && (
            <CompleteSprintDialog sprint={board.sprint} columns={board.columns} onClose={() => setCompleting(false)} />
        )}
        </>
    )
}