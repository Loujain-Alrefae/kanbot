import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { removeProjectAccess } from "@/lib/projectCache"
import { useAuthStore } from "@/store/auth.store"
import { projectKeys, projectsApi } from "@/api/projects"
import { useRequireProjectPermission } from "@/features/projects/useProjectPermissions"
import type { CreateProjectRequest, UpdateProjectRequest } from "@/types/api"

export function useProjects(refreshAccess = false) {
    return useQuery({
        queryKey: projectKeys.all,
        queryFn: ({ signal }) => projectsApi.list(signal),
        refetchOnMount: refreshAccess ? "always" : true,
        refetchInterval: refreshAccess ? 30_000 : false,
    })
}

export function useProject(id: string | undefined) {
    return useQuery({
        queryKey: projectKeys.detail(id ?? ""),
        queryFn: ({ signal }) => projectsApi.get(id ?? "", signal),
        enabled: Boolean(id),
    })
}

export function useCreateProject() {
    const qc = useQueryClient()
    return useMutation({
        mutationFn: (body: CreateProjectRequest) => projectsApi.create(body),
        onSuccess: async () => {
        await qc.invalidateQueries({ queryKey: projectKeys.all })
        toast.success("Project created")
        },
    })
}

export function useUpdateProject() {
    const requirePermission = useRequireProjectPermission()
    const qc = useQueryClient()
    return useMutation({
        mutationFn: ({ id, body }: { id: string; body: UpdateProjectRequest }) => {
            requirePermission(body.key === undefined ? "editProject" : "manageProject", id)
            return projectsApi.update(id, body)
        },
        onSuccess: () => {
        qc.invalidateQueries({ queryKey: projectKeys.all })
        toast.success("Project updated")
        },
    })
}

export function useDeleteProject() {
    const requirePermission = useRequireProjectPermission()
    const qc = useQueryClient()
    const session = useAuthStore((state) => state.sessionVersion)
    return useMutation({
        mutationFn: (id: string) => {
            requirePermission("manageProject", id)
            return projectsApi.remove(id)
        },
        onSuccess: (_result, id) => {
        const current = useAuthStore.getState()
        if (current.sessionVersion !== session) return
        removeProjectAccess(qc, id, current.user?.id)
        toast.success("Project deleted")
        },
        onError: (err) => toast.error(err.message),
    })
}