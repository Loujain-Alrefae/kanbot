export function AuthFeedback({ error, status }: { error?: string | null; status?: string | null }) {
    if (error) return <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>
    if (status) return <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">{status}</p>
    return null
}
