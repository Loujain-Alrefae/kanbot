import { api } from "./client"
import type { ProjectInvitationView } from "@/types/api"

export type ReceivedInvitation = Pick<ProjectInvitationView, "id" | "projectId" | "role" | "expiresAt"> & { projectName: string }
export type InvitationDecision = "accept" | "decline"

const path = "/me/invitations"

function received({ id, projectId, role, expiresAt, projectName }: ReceivedInvitation): ReceivedInvitation {
    return { id, projectId, role, expiresAt, projectName }
}

export const receivedInvitationsApi = {
    async claim(token: string, signal?: AbortSignal) {
        const { invitation } = await api.post<{ invitation: ReceivedInvitation }>(path + "/claim", { token }, { signal })
        return received(invitation)
    },
    async list(signal?: AbortSignal) {
        const { invitations } = await api.get<{ invitations: ReceivedInvitation[] }>(path, signal)
        return invitations.map(received)
    },
    async respond(id: string, decision: InvitationDecision, signal?: AbortSignal) {
        const { invitation } = await api.post<{ invitation: ProjectInvitationView }>(
            path + "/" + encodeURIComponent(id) + "/" + decision, undefined, { signal },
        )
        return invitation.status
    },
}
