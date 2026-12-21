import { useRef, useState } from "react"
import { Link, useParams } from "react-router"
import { MoreHorizontal, UserPlus } from "lucide-react"
import { toast } from "sonner"
import { PageHeader } from "@/components/layout/PageHeader"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { EmptyState } from "@/components/EmptyState"
import { ErrorState } from "@/components/ErrorState"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import { useEmailVerification } from "@/features/auth/hooks/useEmailVerification"
import { useProjectPermissions } from "@/features/projects/useProjectPermissions"
import { ProjectRoleBadge } from "@/features/projects/components/ProjectRoleBadge"
import { useProject } from "@/hooks/useProjects"
import { formatDate } from "@/lib/format"
import { useAuthStore } from "@/store/auth.store"
import type { InvitationRole, ProjectMemberView, ProjectRole } from "@/types/api"
import { InviteMemberDialog } from "./InviteMemberDialog"
import { TeamInvitations } from "./TeamInvitations"
import { teamError, teamPolicy } from "./teamPolicy"
import { useProjectInvitations, useProjectMembers, useTeamChange, type TeamChange } from "./useProjectTeam"

const order: Record<ProjectRole, number> = { owner: 0, admin: 1, member: 2 }

type Confirmation = {
    change: Exclude<TeamChange, { kind: "invite" }>
    title: string
    description: string
    label: string
}

export function MembersPage() {
    const { projectId } = useParams()
    return projectId ? <MembersView key={projectId} projectId={projectId} /> : null
}

function MembersView({ projectId }: { projectId: string }) {
    const viewer = useAuthStore((state) => state.user?.id ?? "")
    const { role, can } = useProjectPermissions(projectId)
    const { data: project } = useProject(projectId)
    const verified = useEmailVerification()
    const policy = teamPolicy(role, can("manageTeam"), viewer)
    const members = useProjectMembers(projectId)
    const [tab, setTab] = useState<"members" | "invitations">("members")
    const [search, setSearch] = useState("")
    const [inviteOpen, setInviteOpen] = useState(false)
    const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
    const writeInFlight = useRef(false)
    const inviteButton = useRef<HTMLButtonElement>(null)
    const changed = useTeamChange(projectId, viewer)
    const showInvitations = policy.manage && tab === "invitations"
    const invitations = useProjectInvitations(projectId, viewer, role, showInvitations)
    const currentMembers = members.isSuccess ? members.data : []
    const names = new Map(currentMembers.map(({ userId, name }) => [userId, name]))
    const visibleMembers = currentMembers.filter(({ name }) => name.toLowerCase().includes(search.trim().toLowerCase()))
        .sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId))
    const projectName = project?.name ?? "this project"
    const verifyPath = "/verify-email?" + new URLSearchParams({ redirect: "/projects/" + projectId + "/members" })

    function openMemberAction(member: ProjectMemberView, kind: "role" | "remove") {
        changed.reset()
        if (kind === "role") {
            const next: InvitationRole = member.role === "admin" ? "member" : "admin"
            setConfirmation({ change: { kind, id: member.userId, role: next }, title: "Change member role?",
                description: member.name + " will change from " + member.role + " to " + next + ".", label: "Change role" })
        } else {
            setConfirmation({ change: { kind, id: member.userId }, title: "Remove member?",
                description: member.name + " will lose access to " + projectName + ".", label: "Remove Member" })
        }
    }

    function submit(change: TeamChange) {
        if (writeInFlight.current) return
        writeInFlight.current = true
        changed.mutate(change, {
            onSettled: () => { writeInFlight.current = false },
            onSuccess: () => {
                if (change.kind === "invite") {
                    setInviteOpen(false)
                    setTab("invitations")
                    toast.success("Invitation created successfully.")
                } else {
                    setConfirmation(null)
                    toast.success(change.kind === "role" ? "Member role updated." : change.kind === "remove"
                        ? "Member removed." : "Invitation revoked.")
                }
            },
        })
    }

    const mayUseMemberActions = members.isSuccess && policy.manage
    const displayedQuery = showInvitations ? invitations : members

    return <>
        <PageHeader title="Members" meta={members.isSuccess ? String(currentMembers.length) + " team members" : undefined}
            actions={policy.manage && <Button ref={inviteButton} disabled={changed.isPending}
                onClick={() => { changed.reset(); setInviteOpen(true) }}><UserPlus className="size-4" /> Invite Member</Button>} />
        <div className="space-y-4 p-4 sm:p-6">
            {role === "owner" && verified.isSuccess && !verified.data.emailVerifiedAt && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/40 p-3 text-sm">
                    <span>Verify your email to manage members and invitations.</span>
                    <Link to={verifyPath} className="font-medium underline underline-offset-2">Verify Email</Link>
                </div>
            )}
            {policy.manage && <div role="group" aria-label="Team sections" className="flex flex-wrap gap-2">
                <Button size="sm" variant={!showInvitations ? "default" : "outline"} aria-pressed={!showInvitations}
                    onClick={() => setTab("members")}>Members</Button>
                <Button size="sm" variant={showInvitations ? "default" : "outline"} aria-pressed={showInvitations}
                    onClick={() => setTab("invitations")}>Pending Invitations</Button>
            </div>}
            {displayedQuery.isPending && <div aria-busy="true" aria-label="Loading team" className="space-y-2">
                {[0, 1, 2].map((item) => <Skeleton key={item} className="h-14 w-full rounded-lg" />)}
            </div>}
            {displayedQuery.isError && <ErrorState message={teamError(displayedQuery.error)} onRetry={() => displayedQuery.refetch()} />}
            {showInvitations && invitations.isSuccess && <TeamInvitations rows={invitations.data} names={names}
                pending={changed.isPending} canRevoke={policy.canRevoke} onRevoke={(row) => {
                    changed.reset()
                    setConfirmation({ change: { kind: "revoke", id: row.id }, title: "Revoke invitation?",
                        description: "The invitation for " + row.email + " to join " + projectName + " will no longer be valid.",
                        label: "Revoke Invitation" })
                }} />}
            {!showInvitations && members.isSuccess && <>
                {currentMembers.length > 0 && <Input type="search" aria-label="Search members" placeholder="Search members"
                    className="w-full sm:max-w-xs" value={search} onChange={(event) => setSearch(event.target.value)} />}
                {visibleMembers.length === 0 ? <EmptyState title={search.trim() ? "No matching members" : "No members to display"}
                    description={search.trim() ? "Try a different search." : "Team members will appear here."} /> :
                    <ul className="divide-y rounded-xl border bg-card">
                        {visibleMembers.map((member) => (
                            <li key={member.userId} className="flex flex-wrap items-center gap-3 p-3 sm:p-4">
                                <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">
                                    {member.name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "?"}
                                </span>
                                <div className="min-w-0 flex-1 basis-36">
                                    <p className="font-medium wrap-anywhere">{member.name}
                                        {member.userId === viewer && <span className="ml-2 text-xs text-muted-foreground">You</span>}
                                    </p>
                                    <p className="text-xs text-muted-foreground">Joined {formatDate(member.joinedAt)}</p>
                                </div>
                                <ProjectRoleBadge role={member.role} />
                                {mayUseMemberActions && (policy.canChange(member.role) || policy.canRemove(member.role)) && (
                                    <DropdownMenu>
                                        <DropdownMenuTrigger aria-label={"Actions for " + member.name} disabled={changed.isPending}
                                            className="flex size-9 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
                                            <MoreHorizontal className="size-4" aria-hidden="true" />
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end">
                                            {policy.canChange(member.role) && <DropdownMenuItem onClick={() => openMemberAction(member, "role")}>Change Role</DropdownMenuItem>}
                                            {policy.canRemove(member.role) && <DropdownMenuItem className="text-destructive" onClick={() => openMemberAction(member, "remove")}>Remove Member</DropdownMenuItem>}
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                )}
                            </li>
                        ))}
                    </ul>}
            </>}
        </div>
        {inviteOpen && policy.manage && <InviteMemberDialog project={projectName} canInviteAdmin={policy.canInvite("admin")}
            returnFocus={inviteButton} pending={changed.isPending} error={changed.isError ? teamError(changed.error, "invite") : undefined}
            onClose={() => setInviteOpen(false)} onInvite={(email, role) => submit({ kind: "invite", email, role })} />}
        {confirmation && policy.manage && <ConfirmDialog open onOpenChange={(open) => { if (!open) setConfirmation(null) }}
            title={confirmation.title} description={confirmation.description} confirmLabel={confirmation.label}
            loading={changed.isPending} loadingLabel="Saving…" destructive={confirmation.change.kind !== "role"}
            error={changed.isError ? teamError(changed.error, confirmation.change.kind) : undefined}
            onConfirm={() => submit(confirmation.change)} />}
    </>
}