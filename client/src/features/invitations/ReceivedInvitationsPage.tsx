import { useEffect, useRef, useState } from "react"
import { Link, useLocation } from "react-router"
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query"
import { Mail } from "lucide-react"
import { ApiError } from "@/api/client"
import { projectKeys, projectsApi } from "@/api/projects"
import { receivedInvitationsApi, type InvitationDecision, type ReceivedInvitation } from "@/api/receivedInvitations"
import { EmptyState } from "@/components/EmptyState"
import { ErrorState } from "@/components/ErrorState"
import { PageHeader } from "@/components/layout/PageHeader"
import { Spinner } from "@/components/Spinner"
import { Button, buttonVariants } from "@/components/ui/button"
import { useAuthAction } from "@/features/auth/hooks/useAuthAction"
import { ProjectRoleBadge } from "@/features/projects/components/ProjectRoleBadge"
import { projectRole } from "@/features/projects/permissions"
import { useAuthStore } from "@/store/auth.store"
import { receivedRoute } from "./link"

const projects = queryOptions({ queryKey: projectKeys.all, queryFn: ({ signal }) => projectsApi.list(signal) })
const received = (viewer: string) => queryOptions({
    queryKey: ["received-invitations", viewer],
    queryFn: ({ signal }) => receivedInvitationsApi.list(signal),
})

interface Outcome {
    invite: ReceivedInvitation
    decision: InvitationDecision
    confirmed: boolean
}

export function ReceivedInvitationsPage() {
    const selected: unknown = useLocation().state?.invitationId
    const viewer = useAuthStore((state) => state.user?.id ?? "")
    const cache = useQueryClient()
    const action = useAuthAction()
    const [outcome, setOutcome] = useState<Outcome>()
    const [error, setError] = useState<string>()
    const [projectId, setProjectId] = useState<string>()
    const [refresh, setRefresh] = useState(false)
    const outcomeHeading = useRef<HTMLParagraphElement>(null)
    useEffect(() => { if (outcome) outcomeHeading.current?.focus() }, [outcome])
    const options = received(viewer)
    const invitations = useQuery({ ...options, enabled: Boolean(viewer) })
    const needsVerification = invitations.error instanceof ApiError && invitations.error.status === 403

    async function readState(result: Outcome, signal: AbortSignal) {
        const version = useAuthStore.getState().sessionVersion
        await Promise.all([
            cache.cancelQueries({ queryKey: options.queryKey, exact: true }),
            cache.cancelQueries({ queryKey: projects.queryKey, exact: true }),
        ])
        if (signal.aborted || useAuthStore.getState().sessionVersion !== version) return
        const [inbox, projectList] = await Promise.allSettled([
            cache.fetchQuery(options),
            cache.fetchQuery(projects),
        ])
        if (signal.aborted || useAuthStore.getState().sessionVersion !== version) return
        const project = projectList.status === "fulfilled" && projectList.value.find(({ id, role }) =>
            id === result.invite.projectId && Boolean(projectRole(role)))
        setProjectId(project && result.decision === "accept" ? project.id : undefined)
        setRefresh(inbox.status === "rejected" || projectList.status === "rejected" ||
            (result.confirmed && result.decision === "accept" && !project))
    }

    function respond(invite: ReceivedInvitation, decision: InvitationDecision) {
        if (!invitations.isSuccess || !invitations.data.some(({ id }) => id === invite.id) || outcome?.invite.id === invite.id) return
        setError(undefined)
        setRefresh(false)
        setProjectId(undefined)
        action.run(async (signal) => {
            let confirmed = false
            try {
                const status = await receivedInvitationsApi.respond(invite.id, decision, signal)
                confirmed = status === (decision === "accept" ? "accepted" : "declined")
            } catch (reason) {
                if (reason instanceof ApiError && reason.status > 0 && reason.status < 500 && reason.code !== "COMMIT_UNKNOWN") throw reason
            }
            if (!signal.aborted) {
                const result = { invite, decision, confirmed }
                setOutcome(result)
                await readState(result, signal)
            }
        }, () => {}, (reason) => {
            const status = reason instanceof ApiError ? reason.status : 0
            setError(status === 429 ? "Too many requests. Wait before trying again." : "This invitation is no longer available. Refresh the list.")
            void invitations.refetch()
            void cache.invalidateQueries({ queryKey: projects.queryKey, exact: true })
        })
    }

    const rows = invitations.isSuccess ? invitations.data : undefined
    const visible = rows?.filter(({ id }) => !outcome?.confirmed || outcome.invite.id !== id)
        .sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
    return <>
        <PageHeader title="Received Invitations" meta={rows && `${visible?.length ?? 0} pending`} actions={
            <Link to="/projects" className={buttonVariants({ variant: "outline" })}>Projects</Link>
        } />
        <div className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            {outcome && <section className="space-y-3 rounded-xl border bg-card p-4">
                <p ref={outcomeHeading} tabIndex={-1} role="status">{outcome.confirmed ? (outcome.decision === "accept" ? "You have successfully joined the project." : "Invitation declined.") :
                    projectId ? "Project access is confirmed. The invitation response could not be verified." :
                    "We couldn't confirm the invitation response. Check its status before taking further action."}</p>
                {projectId && <Link className={buttonVariants()} to={`/projects/${encodeURIComponent(projectId)}`}>Open project</Link>}
                {refresh && <p className="text-sm text-muted-foreground">{outcome.confirmed ? "The latest data couldn't be loaded." : "Checking status only reads your projects and received invitations."}</p>}
                {(refresh || !outcome.confirmed) && <Button variant="outline" disabled={action.pending}
                    onClick={() => action.run((signal) => readState(outcome, signal), () => {}, () => setRefresh(true))}>Check status</Button>}
            </section>}
            {invitations.isPending ? <Spinner /> :
                needsVerification ? <Link className={buttonVariants()} to={"/verify-email?" + new URLSearchParams({ redirect: receivedRoute })}>Verify Email</Link> :
                invitations.isError ? <ErrorState message="Couldn't load received invitations." onRetry={() => invitations.refetch()} /> :
                !visible?.length ? <EmptyState icon={<Mail aria-hidden="true" />} title="You have no pending invitations."
                    description="Open an invitation link from your email to add it here." /> :
                <ul className="space-y-3">
                    {visible.map((row) => <li key={row.id} className="space-y-3 rounded-xl border bg-card p-4">
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="break-all font-semibold">{row.projectName}</h2>
                            <ProjectRoleBadge role={row.role} />
                        </div>
                        <p className="text-sm text-muted-foreground">Expires <time dateTime={row.expiresAt}>{new Date(row.expiresAt).toLocaleDateString()}</time></p>
                        <div className="flex flex-wrap gap-2">
                            <Button disabled={action.pending || outcome?.invite.id === row.id} onClick={() => respond(row, "accept")}>Accept Invitation</Button>
                            <Button variant="outline" disabled={action.pending || outcome?.invite.id === row.id} onClick={() => respond(row, "decline")}>Decline Invitation</Button>
                        </div>
                    </li>)}
                </ul>}
        </div>
    </>
}
