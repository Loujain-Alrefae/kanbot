import { z } from "zod"
import type { UserProfile } from "@/types/api"

export const profileSchema = z.object({
    name: z.string().trim().min(1, "Enter your full name.").max(80),
    jobTitle: z.string().trim().max(100),
    bio: z.string().trim().max(1000),
})

export const passwordSchema = z.object({
    currentPassword: z.string().min(1, "Enter your current password.").max(200),
    newPassword: z.string().min(8, "Use at least 8 characters.").max(200),
    confirmation: z.string().min(1, "Confirm your new password."),
}).refine((value) => value.newPassword === value.confirmation, {
    path: ["confirmation"], message: "The passwords do not match.",
})

export type ProfileValues = z.infer<typeof profileSchema>
export type PasswordValues = z.infer<typeof passwordSchema>

export function profileValues(profile: UserProfile): ProfileValues {
    return { name: profile.name, jobTitle: profile.jobTitle ?? "", bio: profile.bio ?? "" }
}

export function profilePatch(values: ProfileValues) {
    return { name: values.name, jobTitle: values.jobTitle || null, bio: values.bio || null }
}
