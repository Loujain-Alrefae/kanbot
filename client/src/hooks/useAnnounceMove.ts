import { useQueryClient } from "@tanstack/react-query"
import { blockedMoveMessage, canMoveBetween, locateInColumns, moveInColumns } from "@/lib/board"
import { sprintKeys } from "./useSprints"
import { toast } from "sonner"
import { MoveCancelled } from "@/lib/todoMoveQueue"
import type { SprintBoardResponse, Todo, TodoStatus } from "@/types/api"
import { useQueuedTodoMove } from "./useOptimisticMove"

/* Where a todo was BEFORE a move. `position` follows the API: the index in that list. */
export interface MoveOrigin {
    /** Leave undefined when the move did not change the sprint (board moves). */
    sprintId?: string | null
    status: TodoStatus
    position: number
    }

    /*
    * Index of a todo inside its own list (a sprint's status column, or the backlog), read from the unfiltered
    * list of the project. null when it can't be worked out: then no Undo is offered.
    */
    export function positionInList(all: Todo[] | undefined, todo: Todo): number | null {
    if (!all) return null
    const siblings = all
        .filter((item) => item.sprintId === todo.sprintId && (todo.sprintId === null || item.status === todo.status))
        .sort((a, b) => a.order - b.order)
    const index = siblings.findIndex((item) => item.id === todo.id)
    return index === -1 ? null : index
    }

    /*
    * Shows the success toast of a move with an "Undo" button. Undo sends the move back to where it came from.
    * The undo itself shows a plain toast (no second Undo), so there is no loop. Moves only: a deleted todo
    * can't come back with its key.
    */
    export function useAnnounceMove() {
    const queryClient = useQueryClient()
    const queue = useQueuedTodoMove()

    return function announceMove(todo: Todo, origin: MoveOrigin, message: string) {
        async function undo() {
        if (queue.isSynchronizing(todo.id)) {
            toast.info("Wait for the task to refresh before moving it again.")
            return
        }
        const boardKey = origin.sprintId === undefined && todo.sprintId !== null
            ? sprintKeys.board(todo.projectId, todo.sprintId)
            : undefined
        if (boardKey) {
            const board = queryClient.getQueryData<SprintBoardResponse>(boardKey)
            const current = board && locateInColumns(board.columns, todo.id)
            if (!current) {
                toast.info("Reopen the sprint board to check the current column.")
                return
            }
            if (!canMoveBetween(current.status, origin.status)) {
                toast.info(blockedMoveMessage(todo, current.status))
                return
            }
        }
        try {
            await queue.run<SprintBoardResponse>({
                id: todo.id,
                body: {
                    ...(origin.sprintId !== undefined && { sprintId: origin.sprintId }),
                    ...(boardKey && { status: origin.status }),
                    position: origin.position,
                },
            }, boardKey && {
                queryKey: boardKey,
                apply: (board) => ({ ...board, columns: moveInColumns(board.columns, todo.id, origin.status, origin.position) }),
            }, todo.projectId)
            toast.success(`${todo.key} moved back`)
        } catch (err) {
            if (!(err instanceof MoveCancelled)) {
                toast.error("Couldn't undo the move", { description: err instanceof Error ? err.message : undefined })
            }
        }
        }

        toast.success(message, { duration: 8000, action: { label: "Undo", onClick: () => void undo() } })
    }
}
