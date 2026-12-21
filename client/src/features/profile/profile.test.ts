import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { avatarColorIndex, initialsForName } from "@/lib/avatar"
import { profileKey } from "@/api/profile"
import { useAuthStore } from "@/store/auth.store"
import type { UserProfile } from "@/types/api"
import { cancelProfileReads, publishProfile } from "./profile-cache"
import { passwordSchema, profilePatch, profileSchema } from "./profile-forms"

vi.hoisted(() => {
    const values = new Map<string, string>()
    vi.stubGlobal("localStorage", {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    })
})

const user = { id: "owner", name: "Original User", email: "owner@example.test", createdAt: "2026-03-01T10:00:00.000Z" }
const revised: UserProfile = { ...user, name: "Updated User", jobTitle: null, bio: "Private bio", emailVerified: true }

describe("profile", () => {
    it("keeps Unicode graphemes and accepts single-word and multi-word names", () => {
        expect(initialsForName("  Lina    Othman ")).toBe("LO")
        expect(initialsForName("ليلى أحمد")).toBe("لأ")
        expect(initialsForName("مُنى")).toBe("مُ")
        expect(initialsForName(" Álvaro")).toBe("Á")
        expect(initialsForName("  ")).toBe("?")
    })

    it("derives a stable in-range color from the identifier", () => {
        expect(avatarColorIndex("owner", 6)).toBe(avatarColorIndex("owner", 6))
        const indexes = ["owner", "admin", "member", "مُنى", "🚀"].map((id) => avatarColorIndex(id, 6))
        expect(indexes.every((index) => index >= 0 && index < 6)).toBe(true)
        expect(new Set(indexes).size).toBeGreaterThan(1)
    })

    it("validates the name and limits, and converts cleared optional fields to null", () => {
        const input = profileSchema.parse({ name: "  Hana  ", jobTitle: " ", bio: " bio " })
        expect(profilePatch(input)).toEqual({ name: "Hana", jobTitle: null, bio: "bio" })
        expect(profileSchema.safeParse({ name: " ", jobTitle: "", bio: "" }).success).toBe(false)
        expect(profileSchema.safeParse({ name: "Hana", jobTitle: "a".repeat(101), bio: "a".repeat(1001) }).success).toBe(false)
    })

    it("requires a matching new password without trimming credentials", () => {
        const existing = { currentPassword: "  old password ", newPassword: "different password", confirmation: "mismatch" }
        expect(passwordSchema.safeParse(existing).success).toBe(false)
        const valid = passwordSchema.parse({ ...existing, confirmation: existing.newPassword })
        expect(valid.currentPassword).toBe(existing.currentPassword)
        expect(passwordSchema.safeParse({ currentPassword: "", newPassword: "weak", confirmation: "weak" }).success).toBe(false)
    })

    it("updates only the current identity and relevant rosters, without moving private data to auth", () => {
        const cache = new QueryClient()
        useAuthStore.getState().setSession("fixture", user)
        const { sessionVersion } = useAuthStore.getState()
        const role = { userId: user.id, name: user.name, role: "admin", joinedAt: user.createdAt }
        cache.setQueryData(["members", "team"], [role])
        cache.setQueryData(["members", "other"], [{ ...role, userId: "another" }])
        cache.setQueryData(["projects"], [{ id: "project" }])
        expect(publishProfile(cache, sessionVersion, revised)).toBe(true)
        expect(useAuthStore.getState().user).toEqual({ ...user, name: revised.name })
        expect(cache.getQueryData(profileKey(sessionVersion))).toEqual(revised)
        expect(cache.getQueryData(["members", "team"])).toEqual([{ ...role, name: revised.name }])
        expect(cache.getQueryData(["members", "other"])).toEqual([{ ...role, userId: "another" }])
        expect(cache.getQueryData(["projects"])).toEqual([{ id: "project" }])
        cache.clear()
    })

    it("does not publish a late result after switching accounts", async () => {
        const oldCache = new QueryClient()
        useAuthStore.getState().setSession("fixture-old", user)
        const { sessionVersion } = useAuthStore.getState()
        await cancelProfileReads(oldCache, sessionVersion, user.id)
        const other = { ...user, id: "other", name: "Another User" }
        useAuthStore.getState().setSession("fixture-new", other)
        expect(publishProfile(oldCache, sessionVersion, revised)).toBe(false)
        expect(oldCache.getQueryData(profileKey(sessionVersion))).toBeUndefined()
        expect(useAuthStore.getState().user).toEqual(other)
        oldCache.clear()
    })
})
