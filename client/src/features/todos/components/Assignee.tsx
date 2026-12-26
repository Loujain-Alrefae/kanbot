import { OptionSelect } from "@/components/OptionSelect"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ApiError, api } from "@/api/client"
import { projectKeys } from "@/api/projects"
import { UserAvatar } from "@/components/UserAvatar"
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { useProjectMembers } from "@/features/team/useProjectTeam"
import { useAuthStore } from "@/store/auth.store"
import type { Todo } from "@/types/api"

const filterOptions = [
    { value: "", label: "All assignees" },
    { value: "me", label: "Assigned to me" },
    { value: "unassigned", label: "Unassigned" },
]

export function AssigneeLabel({ assignee }: { assignee: Todo["assignee"] }) {
    if (assignee === undefined) return null
    if (!assignee) return <span className="text-xs text-muted-foreground">Unassigned</span>
    return <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs">
        <UserAvatar userId={assignee.id} name={assignee.name} size="sm" className="size-6" />
        <span className="truncate" title={assignee.name} dir="auto">{assignee.name}</span>
    </span>
}

export function AssigneeFilter({ projectId, value, onChange }: { projectId: string; value: string; onChange: (value: string) => void }) {
    const { role, verified } = useProjectPermissions(projectId)
    const members = useProjectMembers(projectId, Boolean(role && verified))
    const roster = members.isSuccess ? members.data.map(({ userId, name }) => ({ value: userId, label: name })) : []
    const options = [...filterOptions]
    if (value && !options.some((option) => option.value === value) && !roster.some((option) => option.value === value)) {
        options.push({ value, label: "Unavailable member" })
    }
    return <OptionSelect aria-label="Filter by assignee" className="w-44 max-w-full" value={value}
        onChange={onChange} options={[...options, ...roster]} />
}

export function AssigneeEditor({ todo }: { todo: Todo }) {
    const { role, verified } = useProjectPermissions(todo.projectId)
    const actor = useAuthStore((state) => state.user?.id)
    const version = useAuthStore((state) => state.sessionVersion)
    const cache = useQueryClient()
    const canManage = role === "owner" || (verified && role === "admin")
    const members = useProjectMembers(todo.projectId, canManage && todo.assignee !== undefined)
    const save = useMutation({
        mutationFn: (assigneeId: string | null) => api.patch("/todos/" + encodeURIComponent(todo.id) + "/assignee", { assigneeId }),
        retry: false,
        onSettled: async (_result, error) => {
            if (useAuthStore.getState().sessionVersion !== version) return
            if (error instanceof ApiError && [400, 403, 404, 409].includes(error.status)) {
                await Promise.all([
                    cache.invalidateQueries({ queryKey: projectKeys.all }),
                    cache.invalidateQueries({ queryKey: ["members", todo.projectId] }),
                ])
            }
            if (useAuthStore.getState().sessionVersion !== version) return
            await Promise.all([
                cache.invalidateQueries({ queryKey: ["todos", todo.projectId] }),
                cache.invalidateQueries({ queryKey: ["sprints", todo.projectId, "board"] }),
                cache.invalidateQueries({ queryKey: ["todo", todo.projectId, todo.id] }),
                cache.invalidateQueries({ queryKey: ["notifications", version] }),
            ])
        },
    })
    if (todo.assignee === undefined) return null
    const previous = todo.assignee?.id
    const canClaim = verified && role === "member" && actor && !previous
    const canRelease = verified && role === "member" && actor && previous === actor

    return <div className="mb-4 space-y-2 border-b pb-3">
        <p className="text-sm font-medium">Assignee</p>
        <AssigneeLabel assignee={todo.assignee} />
        {canManage && members.isSuccess && <OptionSelect aria-label="Assignee" className="w-44 max-w-full"
            value={previous ?? ""} disabled={save.isPending} onChange={(value) => save.mutate(value || null)}
            options={[
                { value: "", label: "Unassigned" },
                ...(todo.assignee && !members.data.some((member) => member.userId === previous)
                    ? [{ value: todo.assignee.id, label: todo.assignee.name }] : []),
                ...members.data.map(({ userId, name }) => ({ value: userId, label: name })),
            ]} />}
        {canManage && members.isError && <button type="button" className="block text-sm underline"
            onClick={() => { void members.refetch() }}>Retry loading members</button>}
        {canClaim && <button type="button" className="block text-sm underline" disabled={save.isPending} onClick={() => save.mutate(actor)}>
            Assign to me
        </button>}
        {canRelease && <button type="button" className="block text-sm underline" disabled={save.isPending} onClick={() => save.mutate(null)}>
            Release assignment
        </button>}
        {save.isPending && <p role="status" className="text-sm">Updating assignment...</p>}
        {save.isError && <p role="alert" className="text-sm text-destructive">Could not confirm the change. Review the current assignment before retrying.</p>}
    </div>
}
