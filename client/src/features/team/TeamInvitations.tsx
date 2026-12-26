import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/EmptyState"
import { ProjectRoleBadge } from "@/features/projects/components/ProjectRoleBadge"
import type { ProjectInvitationView } from "@/types/api"
import { formatDate } from "@/lib/format"

const statusNames = { pending: "Pending", accepted: "Accepted", declined: "Declined", revoked: "Revoked", expired: "Expired" }

interface Props {
    rows: ProjectInvitationView[]
    names: ReadonlyMap<string, string>
    canRevoke(row: ProjectInvitationView): boolean
    onRevoke(row: ProjectInvitationView): void
    pending: boolean
}

export function TeamInvitations({ rows, names, canRevoke, onRevoke, pending }: Props) {
    function items(entries: ProjectInvitationView[]) {
        return <ul className="divide-y overflow-hidden rounded-xl border bg-card">
            {entries.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="min-w-0 flex-1 basis-52 space-y-1">
                        <p className="font-medium wrap-anywhere">{row.email}</p>
                        <p className="text-xs text-muted-foreground">
                            Created {formatDate(row.createdAt)} · Expires {formatDate(row.expiresAt)}
                        </p>
                        {names.has(row.inviterId) && <p className="text-xs text-muted-foreground">Invited by {names.get(row.inviterId)}</p>}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <ProjectRoleBadge role={row.role} />
                        <span className="text-xs font-medium text-muted-foreground">{statusNames[row.status]}</span>
                        {canRevoke(row) && <Button variant="outline" size="sm" disabled={pending}
                            aria-label={"Revoke invitation for " + row.email} onClick={() => onRevoke(row)}>Revoke</Button>}
                    </div>
                </li>
            ))}
        </ul>
    }

    const active = rows.filter((row) => row.status === "pending")
    const history = rows.filter((row) => row.status !== "pending")
    return <div className="space-y-5">
        {active.length ? items(active) : <EmptyState title="No pending invitations" description="New invitations appear here." />}
        {history.length > 0 && <details className="space-y-3">
            <summary className="cursor-pointer rounded text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">Invitation history</summary>
            {items(history)}
        </details>}
    </div>
}