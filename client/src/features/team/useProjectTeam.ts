import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ApiError } from "@/api/client"
import { projectKeys } from "@/api/projects"
import { teamApi } from "@/api/team"
import { useRequireProjectPermission } from "@/features/projects/useProjectPermissions"
import { projectRole } from "@/features/projects/permissions"
import type { InvitationRole, ProjectInvitationView, ProjectListEntry, ProjectMemberView, ProjectRole } from "@/types/api"
import { teamPolicy } from "./teamPolicy"

const membersKey = (id: string) => ["members", id] as const
const invitationPrefix = (id: string) => ["invitations", id] as const
const invitationsKey = (id: string, viewer: string, role: ProjectRole | undefined) => [...invitationPrefix(id), viewer, role] as const

export function useProjectMembers(projectId: string, enabled = true) {
    return useQuery({ queryKey: membersKey(projectId), enabled, queryFn: ({ signal }) => teamApi.members(projectId, signal) })
}

export function useProjectInvitations(projectId: string, viewer: string, role: ProjectRole | undefined, enabled: boolean) {
    return useQuery({
        queryKey: invitationsKey(projectId, viewer, enabled ? role : undefined),
        queryFn: ({ signal }) => teamApi.invitations(projectId, signal),
        enabled,
        gcTime: 0,
    })
}

export type TeamChange =
    | { kind: "invite"; email: string; role: InvitationRole }
    | { kind: "role"; id: string; role: InvitationRole }
    | { kind: "remove" | "revoke"; id: string }

export function useTeamChange(projectId: string, viewer: string) {
    const requirePermission = useRequireProjectPermission(projectId)
    const cache = useQueryClient()

    return useMutation({
        retry: false,
        mutationFn: async (change: TeamChange) => {
            requirePermission("manageTeam")
            const role = projectRole(cache.getQueryData<ProjectListEntry[]>(projectKeys.all)?.find((project) => project.id === projectId)?.role)
            const policy = teamPolicy(role, true, viewer)
            const denied = () => new ApiError(403, "FORBIDDEN", "Action unavailable.")
            if (change.kind === "invite") {
                if (!policy.canInvite(change.role)) throw denied()
                await teamApi.invite(projectId, change.email, change.role)
                return
            }
            if (change.kind === "revoke") {
                const state = cache.getQueryState<ProjectInvitationView[]>(invitationsKey(projectId, viewer, role))
                const target = state?.status === "success" ? state.data?.find((row) => row.id === change.id) : undefined
                if (!target || !policy.canRevoke(target)) throw denied()
                await teamApi.revoke(projectId, change.id)
                return
            }
            const state = cache.getQueryState<ProjectMemberView[]>(membersKey(projectId))
            const target = state?.status === "success" ? state.data?.find((member) => member.userId === change.id) : undefined
            if (change.kind === "role") {
                if (!target || !policy.canChange(target.role) || target.role === change.role) throw denied()
                await teamApi.changeRole(projectId, change.id, change.role)
            } else {
                if (!target || !policy.canRemove(target.role)) throw denied()
                await teamApi.remove(projectId, change.id)
            }
        },
        onSettled: async (_data, _error, change) => {
            const refresh = [cache.invalidateQueries({ queryKey: invitationPrefix(projectId) })]
            if (change.kind === "role" || change.kind === "remove") {
                refresh.push(cache.invalidateQueries({ queryKey: membersKey(projectId), exact: true }))
            }
            await Promise.all(refresh)
        },
    })
}