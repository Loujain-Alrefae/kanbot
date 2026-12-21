import { api } from "./client"
import type {CreateProjectRequest, ProjectListEntry, ProjectWithStats, UpdateProjectRequest} from "@/types/api"

export const projectKeys = {
    all: ["projects"] as const,
    detail: (id: string) => ["projects", id] as const,
}

export const projectsApi = {
    list: (signal?: AbortSignal) => api.get<{ projects: ProjectListEntry[] }>("/projects", signal).then((r) => r.projects),
    get: (id: string, signal?: AbortSignal) => api.get<{ project: ProjectWithStats }>(`/projects/${id}`, signal).then((r) => r.project),
    create: (body: CreateProjectRequest) => api.post<{ project: ProjectWithStats }>("/projects", body).then((r) => r.project),
    update: (id: string, body: UpdateProjectRequest) =>
        api.patch<{ project: ProjectWithStats }>(`/projects/${id}`, body).then((r) => r.project),
    remove: (id: string) => api.delete<void>(`/projects/${id}`),
}