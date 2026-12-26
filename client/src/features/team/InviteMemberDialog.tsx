import type { RefObject } from "react"
import { Controller, useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { z } from "zod"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { OptionSelect } from "@/components/OptionSelect"
import { Input } from "@/components/ui/input"
import type { InvitationRole } from "@/types/api"

const schema = z.object({
    email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.").max(254)),
    role: z.enum(["admin", "member"]),
})

interface InviteMemberDialogProps {
    project: string
    canInviteAdmin: boolean
    pending: boolean
    error?: string
    returnFocus: RefObject<HTMLButtonElement | null>
    onClose(): void
    onInvite(email: string, role: InvitationRole): void
}

export function InviteMemberDialog({ project, canInviteAdmin, pending, error, returnFocus, onClose, onInvite }: InviteMemberDialogProps) {
    const { control, register, handleSubmit, formState: { errors } } = useForm({
        resolver: zodResolver(schema),
        defaultValues: { email: "", role: "member" },
    })

    return (
        <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
            <DialogContent finalFocus={returnFocus} showCloseButton={!pending}>
                <DialogHeader>
                    <DialogTitle>Invite Member</DialogTitle>
                    <DialogDescription>Invite someone to join {project}.</DialogDescription>
                </DialogHeader>
                <form className="space-y-4" noValidate onSubmit={handleSubmit(({ email, role }) => {
                    if (!pending && (role === "member" || canInviteAdmin)) onInvite(email, role)
                })}>
                    <div className="space-y-1.5">
                        <label htmlFor="invite-email" className="text-sm font-medium">Email address</label>
                        <Input id="invite-email" type="email" autoComplete="email" disabled={pending}
                            aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? "invite-email-error" : undefined}
                            {...register("email")} />
                        {errors.email && <p id="invite-email-error" className="text-sm text-destructive">{errors.email.message}</p>}
                    </div>
                    <div className="space-y-1.5">
                        <label htmlFor="invite-role" className="text-sm font-medium">Role</label>
                        <Controller name="role" control={control} render={({ field }) =>
                            <OptionSelect id="invite-role" aria-label="Role" value={field.value} onChange={field.onChange}
                                disabled={pending} options={canInviteAdmin ? [
                                    { value: "member", label: "Member" },
                                    { value: "admin", label: "Admin" },
                                ] : [{ value: "member", label: "Member" }]} />
                        } />
                    </div>
                    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                    <DialogFooter>
                        <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
                        <Button type="submit" disabled={pending}>{pending ? "Creating invitation…" : "Send Invitation"}</Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    )
}