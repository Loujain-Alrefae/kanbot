import type { ReactNode } from "react"
import { ShortcutsHelpButton } from "@/components/ShortcutsHelpButton"
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { ProjectRoleBadge } from "@/features/projects/components/ProjectRoleBadge"
import { ThemeToggle } from "@/components/ThemeToggle"
import { AskAiButton } from "@/features/ai/components/AskAiButton"

interface PageHeaderProps {
    title: string
    meta?: string
    actions?: ReactNode
}

export function PageHeader({ title, meta, actions }: PageHeaderProps) {
    const { role, can } = useProjectPermissions()

    return (
        <header className="flex min-h-16 flex-wrap items-center justify-between gap-3 border-b px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h1 className="font-display text-xl font-extrabold tracking-tight">{title}</h1>
            <ProjectRoleBadge role={role} />
            <ShortcutsHelpButton />
            {meta && <span className="text-sm text-muted-foreground">{meta}</span>}
        </div>

        <div className="flex items-center gap-4">
            {actions}
            {can("aiChat") && <AskAiButton />}
            <ThemeToggle variant="outline" className="hidden size-10 lg:inline-flex" />
        </div>
    </header>
    )
}