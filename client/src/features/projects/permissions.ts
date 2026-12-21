import type { ProjectListEntry, ProjectRole } from "@/types/api"

const common = ["read", "editTodo", "aiChat", "aiGenerate", "aiEstimate", "aiStandup"] as const
const lead = [...common, "deleteTodo", "sprint", "editProject", "aiPlan", "aiSummary", "manageTeam"] as const
const matrix = {
    owner: [...lead, "manageProject"],
    admin: lead,
    member: common,
} as const

export type ProjectPermission = (typeof matrix.owner)[number]
export type ProjectFilter = "all" | "owned" | "shared"

export function projectRole(role: unknown): ProjectRole | undefined {
    return role === "owner" || role === "admin" || role === "member" ? role : undefined
}

export function canProject(role: unknown, permission: ProjectPermission, emailVerified = false) {
    const known = projectRole(role)
    const permissions: readonly ProjectPermission[] = known ? matrix[known] : []
    return permissions.includes(permission) && (permission !== "manageTeam" || emailVerified)
}

export function projectMatches(project: ProjectListEntry, filter: ProjectFilter, search: string) {
    const role = projectRole(project.role)
    if (filter === "owned" && role !== "owner") return false
    if (filter === "shared" && role !== "admin" && role !== "member") return false
    const term = search.trim().toLowerCase()
    return !term || [project.name, project.key, project.description].some((value) => value.toLowerCase().includes(term))
}