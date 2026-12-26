import { ApiError } from "@/api/client"
import type { InvitationRole, ProjectInvitationView, ProjectRole } from "@/types/api"
import { canProject } from "@/features/projects/permissions"

export function teamPolicy(role: ProjectRole | undefined, verified: boolean, actorId: string) {
    const manage = canProject(role, "manageTeam", verified)
    return {
        manage,
        canInvite: (target: InvitationRole) => manage && (role === "owner" || target === "member"),
        canChange: (target: ProjectRole) => manage && role === "owner" && target !== "owner",
        canRemove: (target: ProjectRole) => manage && target !== "owner" && (role === "owner" || target === "member"),
        canRevoke: (target: ProjectInvitationView) => manage && target.status === "pending" &&
            (role === "owner" || (target.inviterId === actorId && target.role === "member")),
    }
}

export function teamError(error: unknown, operation?: "invite" | "revoke" | "role" | "remove") {
    if (!(error instanceof ApiError)) return "This action could not be completed."
    if (error.status === 401) return "Your session expired. Log in again."
    if (error.status === 403) return "This action is unavailable with your current permissions."
    if (error.status === 404) return "This item is no longer available. Check the refreshed list."
    if (error.status === 429) return "Too many team requests. Wait before trying again."
    if (error.code === "EMAIL_UNAVAILABLE") return "Invitation delivery is currently unavailable."
    if (error.status === 409) {
        return operation === "invite" ? "An invitation cannot be created for this address. Check the pending invitations or try another address."
            : "This item changed. Check the refreshed list."
    }
    if (error.status === 400) return "Check the email address and role before sending the request."
    if (operation && (error.status === 0 || error.status >= 500 || error.code === "COMMIT_UNKNOWN")) {
        return "We couldn't confirm the result. Check the refreshed list before trying again."
    }
    return "Could not load team details. Try again."
}