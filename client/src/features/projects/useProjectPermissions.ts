import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useParams } from "react-router"
import { authApi } from "@/api/auth"
import { emailVerificationKey } from "@/features/auth/hooks/useEmailVerification"
import { ApiError } from "@/api/client"
import { projectKeys, projectsApi } from "@/api/projects"
import { useAuthStore } from "@/store/auth.store"
import type { EmailVerificationStatus } from "@/api/auth"
import type { ProjectListEntry } from "@/types/api"
import { canProject, projectRole, type ProjectPermission } from "./permissions"

export function useProjectPermissions(projectId?: string) {
    const params = useParams()
    const { data, isSuccess } = useQuery<ProjectListEntry[]>({ queryKey: projectKeys.all, queryFn: ({ signal }) => projectsApi.list(signal), enabled: false })
    const version = useAuthStore((state) => state.sessionVersion)
    const verification = useQuery({ queryKey: emailVerificationKey(version),
        queryFn: ({ signal }) => authApi.emailVerification(signal), enabled: false })
    const verified = verification.isSuccess && Boolean(verification.data.emailVerifiedAt)
    const id = projectId ?? params.projectId
    const role = isSuccess ? projectRole(data.find((project) => project.id === id)?.role) : undefined
    return { role, verified, can: (permission: ProjectPermission) => canProject(role, permission, verified) }
}

export function useRequireProjectPermission(projectId?: string) {
    const cache = useQueryClient()
    const params = useParams()
    const version = useAuthStore((state) => state.sessionVersion)

    return (permission: ProjectPermission, id = projectId ?? params.projectId) => {
        const projects = cache.getQueryState<ProjectListEntry[]>(projectKeys.all)
        const role = projects?.status === "success" ? projects.data?.find((project) => project.id === id)?.role : undefined
        const verification = cache.getQueryState<EmailVerificationStatus>(emailVerificationKey(version))
        const verified = verification?.status === "success" && Boolean(verification.data?.emailVerifiedAt)
        if (useAuthStore.getState().sessionVersion !== version || !canProject(role, permission, verified)) {
            throw new ApiError(403, "FORBIDDEN", "Your project permissions do not allow this action.")
        }
    }
}