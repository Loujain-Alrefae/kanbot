import { cn } from "@/lib/utils"
import type { ProjectRole } from "@/types/api"
import { projectRole } from "../permissions"

const roles: Record<ProjectRole, { label: string; tone: string }> = {
    owner: { label: "Owner", tone: "bg-primary/10 text-primary" },
    admin: { label: "Admin", tone: "bg-sky-100 text-sky-800 dark:bg-sky-400/15 dark:text-sky-200" },
    member: { label: "Member", tone: "bg-muted text-muted-foreground" },
}

export function ProjectRoleBadge({ role }: { role: unknown }) {
    const known = projectRole(role)
    if (!known) return null
    const { label, tone } = roles[known]
    return <span className={cn("inline-flex shrink-0 rounded px-1.5 py-0.5 text-xs font-medium", tone)}>{label}</span>
}