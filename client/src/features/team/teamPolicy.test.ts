import { describe, expect, it } from "vitest"
import { ApiError } from "@/api/client"
import type { ProjectInvitationView } from "@/types/api"
import { teamError, teamPolicy } from "./teamPolicy"

const invite: ProjectInvitationView = { id: "invite", projectId: "project", email: "fixture@example.test",
    role: "member", inviterId: "admin", status: "pending", createdAt: "", expiresAt: "", resolvedAt: null }

describe("team controls", () => {
    it("requires verified email even for the owner", () => {
        expect(teamPolicy("owner", false, "owner").manage).toBe(false)
        expect(teamPolicy("member", true, "member").canInvite("member")).toBe(false)
        expect(teamPolicy(undefined, true, "unknown").canRemove("member")).toBe(false)
    })
    it("limits admins to member actions and their own pending invitations", () => {
        const admin = teamPolicy("admin", true, "admin")
        expect(admin.canInvite("member")).toBe(true)
        expect(admin.canInvite("admin")).toBe(false)
        expect(admin.canChange("member")).toBe(false)
        expect(admin.canRemove("member")).toBe(true)
        expect(admin.canRemove("admin")).toBe(false)
        expect(admin.canRevoke(invite)).toBe(true)
        expect(admin.canRevoke({ ...invite, inviterId: "owner" })).toBe(false)
        expect(admin.canRevoke({ ...invite, role: "admin" })).toBe(false)
    })
    it("protects the owner role and closed invitations", () => {
        const owner = teamPolicy("owner", true, "owner")
        expect(owner.canInvite("admin")).toBe(true)
        expect(owner.canChange("admin")).toBe(true)
        expect(owner.canRemove("admin")).toBe(true)
        expect(owner.canRemove("owner")).toBe(false)
        expect(owner.canChange("owner")).toBe(false)
        expect(owner.canRevoke(invite)).toBe(true)
        expect(owner.canRevoke({ ...invite, status: "expired" })).toBe(false)
    })
    it("leaves ambiguous writes uncertain and keeps invitation conflicts neutral", () => {
        expect(teamError(new ApiError(500, "COMMIT_UNKNOWN", "internal"), "invite")).toContain("couldn't confirm")
        expect(teamError(new ApiError(409, "CONFLICT", "internal"), "invite")).not.toContain("internal")
    })
})