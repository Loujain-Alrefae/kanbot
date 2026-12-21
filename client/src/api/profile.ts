import { api } from "@/api/client"
import type { UserProfile } from "@/types/api"

export type ProfilePatch = Partial<Pick<UserProfile, "name" | "jobTitle" | "bio">>
export const profileKey = (version: number) => ["account", "profile", version] as const

export const profileApi = {
    async get(signal?: AbortSignal) {
        return (await api.get<{ profile: UserProfile }>("/me/profile", signal)).profile
    },
    async update(changes: ProfilePatch, signal?: AbortSignal) {
        return (await api.patch<{ profile: UserProfile }>("/me/profile", changes, signal)).profile
    },
    changePassword: (body: { currentPassword: string; newPassword: string }, signal: AbortSignal) =>
        api.post<void>("/me/change-password", body, { signal }),
}
