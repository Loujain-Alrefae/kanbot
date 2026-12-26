import { useEffect } from "react"
import { Outlet, useNavigate, useParams } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { ApiError } from "@/api/client"
import { ErrorState } from "@/components/ErrorState"
import { Spinner } from "@/components/Spinner"
import { AiHost } from "@/features/ai/components/AiHost"
import { removeProjectAccess } from "@/lib/projectCache"
import { useAuthStore } from "@/store/auth.store"
import { useProject, useProjects } from "@/hooks/useProjects"
import { projectRole } from "../permissions"

function AccessLost({ projectId }: { projectId: string }) {
    const cache = useQueryClient()
    const navigate = useNavigate()
    const userId = useAuthStore((state) => state.user?.id)

    useEffect(() => {
        removeProjectAccess(cache, projectId, userId)
        toast.error("This project is no longer available to you.", { id: "project-access-lost" })
        navigate("/projects", { replace: true })
    }, [cache, navigate, projectId, userId])

    return null
}

export function ProjectRoute() {
    const { projectId } = useParams()
    return <ProjectAccess key={projectId} projectId={projectId} />
}

function ProjectAccess({ projectId }: { projectId?: string }) {
    const list = useProjects(true)
    const project = useProject(projectId)
    const listed = list.data?.find((entry) => entry.id === projectId)
    const role = projectRole(listed?.role)
    const missing = project.error instanceof ApiError && project.error.status === 404
    const absent = list.isSuccess && list.isFetchedAfterMount && !list.isFetching && !listed
    if (projectId && (missing || absent)) return <AccessLost projectId={projectId} />

    const error = list.error ?? project.error
    if (error) return (
        <div className="p-6"><ErrorState title="We couldn't load this project" message={error.message}
            onRetry={() => { void list.refetch(); void project.refetch() }} /></div>
    )

    if (!projectId || !project.data || !list.isFetchedAfterMount || (!listed && list.isFetching)) return (
        <div className="flex h-64 items-center justify-center"><Spinner /></div>
    )

    if (!role) return <div className="p-6"><ErrorState title="Project role unavailable"
        message="Refresh to check your access to this project." onRetry={() => list.refetch()} /></div>

    // A changed project or role discards open menus and forms before rendering its permitted actions.
    return <ProjectContent key={projectId + ":" + role} />
}

function ProjectContent() {
    return <><Outlet /><AiHost /></>
}