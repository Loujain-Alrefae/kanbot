import { toast } from "sonner"
import { useProjects } from "@/hooks/useProjects"
import { projectMatches } from "@/features/projects/permissions"
import { Dialog, DialogTrigger, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { useEffect, useState } from "react"
import { NotificationPreferences } from "@/features/notifications/NotificationPreferences"
import { notificationPreferencesTarget } from "@/features/notifications/preferences-navigation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { BadgeCheck, CalendarDays, Mail, LockKeyhole, Pencil } from "lucide-react"
import { Link, useLocation, useNavigate } from "react-router"
import { ApiError } from "@/api/client"
import { profileApi, profileKey } from "@/api/profile"
import { ErrorState } from "@/components/ErrorState"
import { ThemeToggle } from "@/components/ThemeToggle"
import { UserAvatar } from "@/components/UserAvatar"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { AuthFeedback } from "@/features/auth/components/AuthFeedback"
import { PasswordField } from "@/features/auth/components/PasswordField"
import { useAuthAction } from "@/features/auth/hooks/useAuthAction"
import { useLogout } from "@/features/auth/hooks/useLogout"
import { useAuthStore } from "@/store/auth.store"
import type { UserProfile } from "@/types/api"
import { cancelProfileReads, publishProfile } from "./profile-cache"
import { passwordSchema, profilePatch, profileSchema, profileValues, type PasswordValues, type ProfileValues } from "./profile-forms"

const panel = "rounded-xl border bg-card p-5 text-card-foreground sm:p-6"
const title = "font-display text-lg font-bold tracking-tight"
const emptyPasswords = { currentPassword: "", newPassword: "", confirmation: "" }
const verifyPath = "/verify-email?" + new URLSearchParams({ redirect: "/profile" })

function FieldError({ id, message }: { id: string; message?: string }) {
    return message ? <p id={id} role="alert" className="text-sm text-destructive">{message}</p> : null
}

function PersonalInformation(props: { profile: UserProfile; version: number }) {
    const [editing, setEditing] = useState(false)
    const { profile } = props
    if (editing) return <ProfileEditor {...props} close={() => setEditing(false)} />
    return <section aria-labelledby="personal-title" className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="personal-title" className={title}>Personal Information</h2>
            <Button variant="outline" onClick={() => setEditing(true)}><Pencil aria-hidden="true" /> Edit Profile</Button>
        </div>
        <dl className="mt-5 grid gap-5 sm:grid-cols-2">
            {([["Full name", profile.name], ["Job title", profile.jobTitle], ["Bio", profile.bio]] as const).map(([label, value]) =>
                <div key={label} className={label === "Bio" ? "sm:col-span-2" : ""}>
                    <dt className="text-sm text-muted-foreground">{label}</dt>
                    <dd dir="auto" className="mt-1 whitespace-pre-wrap wrap-anywhere">{value || "—"}</dd>
                </div>)}
        </dl>
    </section>
}

function ProfileEditor({ profile, version, close }: { profile: UserProfile; version: number; close: () => void }) {
    const cache = useQueryClient()
    const { register, handleSubmit, reset, formState: { errors, dirtyFields, isDirty } } = useForm<ProfileValues>({
        resolver: zodResolver(profileSchema), defaultValues: profileValues(profile),
    })
    const action = useAuthAction()
    const [error, setError] = useState<string | null>(null)

    function submit(values: ProfileValues) {
        setError(null)
        const fields = profilePatch(values)
        const changes = {
            ...(dirtyFields.name && { name: fields.name }),
            ...(dirtyFields.jobTitle && { jobTitle: fields.jobTitle }),
            ...(dirtyFields.bio && { bio: fields.bio }),
        }
        if (!Object.keys(changes).length) return
        action.run(async (signal) => {
            const updated = await profileApi.update(changes, signal)
            await cancelProfileReads(cache, version, updated.id)
            return updated
        }, (updated) => {
            if (!publishProfile(cache, version, updated)) return
            reset(profileValues(updated))
            close()
            toast.success("Profile updated.")
        }, (reason) => {
            setError(reason instanceof ApiError && reason.status < 500 && reason.status !== 0
                ? reason.message : "Your profile could not be saved. Try again.")
        })
    }

    return <section aria-labelledby="personal-title" className={panel}>
        <h2 id="personal-title" className={title}>Personal Information</h2>
        <form className="mt-5 space-y-5" onSubmit={handleSubmit(submit)} noValidate aria-busy={action.pending}>
            <fieldset disabled={action.pending} className="space-y-5">
                <div className="space-y-2">
                    <Label htmlFor="profile-name">Full name</Label>
                    <Input id="profile-name" autoComplete="name" dir="auto" aria-invalid={Boolean(errors.name)}
                        aria-describedby={errors.name ? "profile-name-error" : undefined} {...register("name")} />
                    <FieldError id="profile-name-error" message={errors.name?.message} />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="profile-job">Job title <span className="font-normal text-muted-foreground">(optional)</span></Label>
                    <Input id="profile-job" autoComplete="organization-title" dir="auto" aria-invalid={Boolean(errors.jobTitle)}
                        aria-describedby={errors.jobTitle ? "profile-job-error" : undefined} {...register("jobTitle")} />
                    <FieldError id="profile-job-error" message={errors.jobTitle?.message} />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="profile-bio">Bio <span className="font-normal text-muted-foreground">(optional)</span></Label>
                    <Textarea id="profile-bio" rows={5} dir="auto" aria-invalid={Boolean(errors.bio)}
                        aria-describedby={errors.bio ? "profile-bio-error" : undefined} {...register("bio")} />
                    <FieldError id="profile-bio-error" message={errors.bio?.message} />
                </div>
            </fieldset>
            <AuthFeedback error={error} />
            <Button className="w-full sm:w-auto" disabled={!isDirty || action.pending} type="submit">
                {action.pending ? "Saving…" : "Save Changes"}
            </Button>
            <Button type="button" variant="ghost" disabled={action.pending} onClick={close}>Cancel</Button>
        </form>
    </section>
}

function AccountInformation({ profile }: { profile: UserProfile }) {
    return <section aria-labelledby="account-title" className={panel}>
        <h2 id="account-title" className={title}>Account Information</h2>
        <dl className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <Mail aria-hidden="true" className="size-4" /> Email address
                </dt>
                <dd className="mt-1 wrap-anywhere text-sm font-medium">{profile.email}</dd>
            </div>
            <div>
                <dt className="sr-only">Email verification status</dt>
                <dd>{profile.emailVerified
                    ? <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
                        <BadgeCheck aria-hidden="true" className="size-4" /> Verified
                    </span>
                    : <span className="inline-flex rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200">Unverified</span>}
                </dd>
            </div>
        </dl>
        {!profile.emailVerified && <Button className="mt-4" size="sm" variant="outline" nativeButton={false}
            render={<Link to={verifyPath} />}>Verify email</Button>}
    </section>
}

function Security() {
    const [open, setOpen] = useState(false)
    const { register, handleSubmit, reset, formState: { errors } } = useForm<PasswordValues>({
        resolver: zodResolver(passwordSchema), defaultValues: emptyPasswords,
    })
    const action = useAuthAction()
    const logout = useLogout()
    const navigate = useNavigate()
    const [error, setError] = useState<string | null>(null)

    function submit({ currentPassword, newPassword }: PasswordValues) {
        setError(null)
        action.run((signal) => profileApi.changePassword({ currentPassword, newPassword }, signal), () => {
            reset(emptyPasswords)
            logout()
            void navigate("/login", { replace: true, state: { passwordChanged: true } })
        }, (reason) => {
            if (reason instanceof ApiError) {
                if (reason.status === 403) { setError("The current password is incorrect."); return }
                if (reason.status === 400) { setError("Check the password requirements and try again."); return }
                if (reason.status === 429) { setError("Too many attempts. Wait a few minutes before trying again."); return }
            }
            setError("We couldn't confirm the password change. Before retrying, check whether you can sign in with the new password.")
        })
    }

    const fields = [
        { key: "currentPassword", label: "Current password", autoComplete: "current-password" },
        { key: "newPassword", label: "New password", autoComplete: "new-password" },
        { key: "confirmation", label: "Confirm new password", autoComplete: "new-password" },
    ] as const

    return <section aria-labelledby="security-title" className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="security-title" className={title}><LockKeyhole aria-hidden="true" className="mr-2 inline size-5" />Security</h2>
            <Dialog open={open} onOpenChange={(next) => {
                if (action.pending) return
                if (!next) { reset(emptyPasswords); setError(null) }
                setOpen(next)
            }}>
                <DialogTrigger render={<Button variant="outline" />}>Change Password</DialogTrigger>
                <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
                    <DialogTitle>Change Password</DialogTitle>
        <DialogDescription id="profile-password-hint" className="mt-1 text-sm text-muted-foreground">Use 8–200 characters. Changing your password signs you out on all devices.</DialogDescription>
        <form className="mt-4 space-y-4" onSubmit={handleSubmit(submit)} noValidate aria-busy={action.pending}>
            <fieldset disabled={action.pending} className="space-y-4">
                {fields.map(({ key, label, autoComplete }) => <div key={key} className="space-y-2">
                    <Label htmlFor={"profile-" + key}>{label}</Label>
                    <PasswordField id={"profile-" + key} visibilityLabel={label.toLowerCase()} autoComplete={autoComplete}
                        aria-invalid={Boolean(errors[key])}
                        aria-describedby={errors[key] ? "profile-error-" + key : key === "newPassword" ? "profile-password-hint" : undefined}
                        {...register(key)} />
                    <FieldError id={"profile-error-" + key} message={errors[key]?.message} />
                </div>)}
            </fieldset>
            <AuthFeedback error={error} />
            <Button className="w-full sm:w-auto" variant="outline" type="submit" disabled={action.pending}>
                {action.pending ? "Changing…" : "Change password"}
            </Button>
            <Button type="button" variant="ghost" disabled={action.pending} onClick={() => { reset(emptyPasswords); setError(null); setOpen(false) }}>Cancel</Button>
        </form>
                </DialogContent>
            </Dialog>
        </div>
    </section>
}

function JoinedDate({ createdAt }: { createdAt: string }) {
    const date = new Date(createdAt)
    const label = Number.isNaN(date.getTime()) ? null : new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
        dateStyle: "long", timeZone: "UTC",
    }).format(date)
    return label && <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
        <CalendarDays aria-hidden="true" className="size-4" /> Joined <time dateTime={createdAt}>{label}</time>
    </p>
}

function ProjectOverview() {
    const projects = useProjects(true)
    return <section aria-labelledby="overview-title" className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="overview-title" className={title}>Project Overview</h2>
            <Link to="/projects" className="text-sm font-medium underline underline-offset-4">View All Projects</Link>
        </div>
        {projects.isError ? <p role="alert" className="mt-3 text-sm text-muted-foreground">Project counts are unavailable.</p>
            : !projects.data ? <p role="status" className="mt-3 text-sm text-muted-foreground">Loading projects…</p>
            : <dl className="mt-4 grid grid-cols-2 gap-3">
                {([["owned", "Owned Projects"], ["shared", "Shared Projects"]] as const).map(([filter, label]) =>
                    <div className="rounded-lg border bg-muted/40 p-3" key={filter}>
                        <dt className="text-sm text-muted-foreground">{label}</dt>
                        <dd className="mt-1 text-2xl font-semibold">{projects.data!.filter((project) => projectMatches(project, filter, "")).length}</dd>
                    </div>)}
            </dl>}
    </section>
}

export function ProfilePage() {
    const version = useAuthStore((state) => state.sessionVersion)
    const location = useLocation()
    const [preferencesRequest, setPreferencesRequest] = useState(0)
    useEffect(() => {
        const requestFocus = () => setPreferencesRequest((request) => request + 1)
        window.addEventListener(notificationPreferencesTarget, requestFocus)
        return () => window.removeEventListener(notificationPreferencesTarget, requestFocus)
    }, [])
    const focusPreferences = preferencesRequest ||
        (location.state?.focus === notificationPreferencesTarget ? location.key : undefined)
    const profile = useQuery({
        queryKey: profileKey(version),
        queryFn: ({ signal }) => profileApi.get(signal),
        staleTime: 60_000,
        retry: false,
    })
    const unavailable = profile.error instanceof ApiError && profile.error.status === 404

    return <>
        <header className="flex min-h-16 items-center justify-between gap-3 border-b px-4 py-3 sm:px-6">
            <h1 className="font-display text-xl font-extrabold tracking-tight">My Profile</h1>
            <ThemeToggle variant="outline" className="hidden size-10 lg:inline-flex" />
        </header>
        <div className="mx-auto max-w-6xl space-y-5 px-4 py-5 sm:px-6 lg:py-7">
            {profile.isPending ? <div role="status" aria-label="Loading profile" className="space-y-5">
                <Skeleton className="h-27 w-full rounded-xl" />
                <div className="grid gap-5 lg:grid-cols-2"><Skeleton className="h-78" /><Skeleton className="h-78" /></div>
            </div> : profile.isError ? <ErrorState
                title={unavailable ? "Profile isn’t available on this server" : "Couldn’t load your profile"}
                message={unavailable ? "You can still use your projects and account as usual." : "Try loading your profile again."}
                onRetry={unavailable ? undefined : () => { void profile.refetch() }}>
                {unavailable && <Button variant="outline" nativeButton={false} render={<Link to="/projects" />}>Back to projects</Button>}
            </ErrorState> : <>
                <div className="flex items-center gap-4 rounded-xl border bg-muted/40 p-5 sm:p-6">
                    <UserAvatar userId={profile.data.id} name={profile.data.name} size="lg" />
                    <div className="min-w-0">
                        <p dir="auto" className="wrap-anywhere font-display text-2xl font-extrabold tracking-tight">{profile.data.name}</p>
                        {profile.data.jobTitle && <p dir="auto" className="wrap-anywhere text-sm text-muted-foreground">{profile.data.jobTitle}</p>}
                        <JoinedDate createdAt={profile.data.createdAt} />
                    </div>
                </div>
                <div className="grid items-start gap-5 lg:grid-cols-2">
                    <PersonalInformation profile={profile.data} version={version} />
                    <div className="min-w-0 space-y-5">
                        <AccountInformation profile={profile.data} />
                        <ProjectOverview />
                        <Security />
                        <NotificationPreferences key={version} version={version} focusRequest={focusPreferences} />
                    </div>
                </div>
            </>}
        </div>
    </>
}
