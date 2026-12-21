import { useState } from "react"
import { Link } from "react-router"
import { receivedRoute } from "@/features/invitations/link"
import { FolderPlus, Plus } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { PageHeader } from "@/components/layout/PageHeader"
import { EmptyState } from "@/components/EmptyState"
import { ErrorState } from "@/components/ErrorState"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import { useDeleteProject, useProjects } from "@/hooks/useProjects"
import { cn } from "@/lib/utils"
import { ProjectCard } from "../components/ProjectCard"
import { canProject, projectMatches, type ProjectFilter } from "../permissions"
import { ProjectDialog } from "../components/ProjectDialog"

type DialogState = { mode: "create" } | { mode: "edit"; projectId: string } | null

const projectFilters: { value: ProjectFilter; label: string; empty: string }[] = [
    { value: "all", label: "All Projects", empty: "No projects yet" },
    { value: "owned", label: "My Projects", empty: "No projects you own" },
    { value: "shared", label: "Shared with Me", empty: "No projects shared with you" },
]

/* The one solid indigo button of the screen: 42px, like the toolbar buttons of the design system. */
function NewProjectButton({ onClick, className }: { onClick: () => void; className?: string }) {
    return (
        <Button className={cn("h-10.5 gap-1.5 px-4.5 text-sm font-semibold", className)} onClick={onClick}>
        <Plus className="size-4" aria-hidden="true" />
        New project
        </Button>
    )
}

export function ProjectsPage() {
    const { data, isPending, isError, error, refetch } = useProjects()
    const projects = isError ? undefined : data
    const deleteProject = useDeleteProject()

    const [filter, setFilter] = useState<ProjectFilter>("all")
    const [search, setSearch] = useState("")
    const [dialog, setDialog] = useState<DialogState>(null)
    const [toDelete, setToDelete] = useState<string | null>(null)

    const filtered = projects?.filter((project) => projectMatches(project, filter, search)) ?? []
    const editing = dialog?.mode === "edit" ? projects?.find((project) => project.id === dialog.projectId) : undefined
    const deleting = projects?.find((project) => project.id === toDelete)

    const openCreate = () => setDialog({ mode: "create" })

    const count = projects?.length ?? 0
    const meta = projects ? `${count} ${count === 1 ? "project" : "projects"}` : undefined

    return (
        <>
        <PageHeader title="Projects" meta={meta} actions={
            <Link to={receivedRoute} className={buttonVariants({ variant: "outline" })}>Received Invitations</Link>
        } />

        <div className="space-y-6 p-4 sm:p-6">
            {isPending && (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true" aria-label="Loading projects">
                {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-44 rounded-2xl" />
                ))}
            </div>
            )}

            {isError && <ErrorState message={error.message} onRetry={() => refetch()} />}

            {projects && (
            <>
                <div role="group" aria-label="Project filters" className="flex flex-wrap gap-2">
                    {projectFilters.map(({ value, label }) => <Button key={value} type="button" size="sm"
                        variant={filter === value ? "default" : "outline"} aria-pressed={filter === value}
                        onClick={() => setFilter(value)}>{label}</Button>)}
                </div>
                {/* Search on the left, "New project" on the right, same height. Narrow screens: one under the other, full width. */}
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                <Input
                    type="search"
                    value={search}
                    data-hotkey="search"
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search projects…"
                    aria-label="Search projects"
                    className="h-10.5 w-full hover:border-muted-foreground sm:max-w-xs"
                />
                <NewProjectButton onClick={openCreate} className="w-full sm:w-auto" />
                </div>

                {filtered.length === 0 ? (
                <EmptyState icon={<FolderPlus className="size-6" aria-hidden="true" />}
                    title={search.trim() ? "No matching projects" : projectFilters.find((item) => item.value === filter)?.empty ?? "No projects"}
                    description={search.trim() ? "Try a different search." : filter === "shared" ? "Projects you join appear here." : "Create a project to start planning sprints."} />
                ) : (
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                    {filtered.map((project) => (
                    <ProjectCard
                        key={project.id}
                        project={project}
                        onEdit={(p) => setDialog({ mode: "edit", projectId: p.id })}
                        onDelete={(p) => setToDelete(p.id)}
                    />
                    ))}
                    <button
                    type="button"
                    onClick={openCreate}
                    className="flex min-h-44 items-center justify-center gap-2 rounded-2xl border-2 border-dashed text-sm font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    >
                    <Plus className="size-4" aria-hidden="true" />
                    New project
                    </button>
                </div>
                )}
            </>
            )}
        </div>

        <ProjectDialog
            open={dialog?.mode === "create" || Boolean(editing && canProject(editing.role, "editProject"))}
            onOpenChange={(open) => !open && setDialog(null)}
            project={editing}
        />

        <ConfirmDialog
            open={Boolean(deleting && canProject(deleting.role, "manageProject"))}
            onOpenChange={(open) => !open && setToDelete(null)}
            title="Delete project?"
            description={`This will permanently delete “${deleting?.name ?? ""}” and all of its todos and sprints. This cannot be undone.`}
            confirmLabel="Delete project"
            loading={deleteProject.isPending}
            onConfirm={() => deleting && canProject(deleting.role, "manageProject") && deleteProject.mutate(deleting.id, { onSuccess: () => setToDelete(null) })}
        />
        </>
    )
}