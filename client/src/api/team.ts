import { api } from "./client"
import type { InvitationRole, ProjectInvitationView, ProjectMemberView } from "@/types/api"

const path = (projectId: string) => "/projects/" + encodeURIComponent(projectId)
const segment = encodeURIComponent

export const teamApi = {
    members: (projectId: string, signal?: AbortSignal) =>
        api.get<{ members: ProjectMemberView[] }>(path(projectId) + "/members", signal).then(({ members }) => members),
    invitations: (projectId: string, signal?: AbortSignal) =>
        api.get<{ invitations: ProjectInvitationView[] }>(path(projectId) + "/invitations", signal).then(({ invitations }) => invitations),
    invite: (projectId: string, email: string, role: InvitationRole) =>
        api.post<{ invitation: ProjectInvitationView }>(path(projectId) + "/invitations", { email, role }),
    changeRole: (projectId: string, userId: string, role: InvitationRole) =>
        api.patch<{ member: Pick<ProjectMemberView, "userId" | "role"> }>(path(projectId) + "/members/" + segment(userId), { role }),
    remove: (projectId: string, userId: string) =>
        api.delete<void>(path(projectId) + "/members/" + segment(userId)),
    revoke: (projectId: string, invitationId: string) =>
        api.post<{ invitation: ProjectInvitationView }>(path(projectId) + "/invitations/" + segment(invitationId) + "/revoke"),
}