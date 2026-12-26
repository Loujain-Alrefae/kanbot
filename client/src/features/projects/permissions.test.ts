import { describe, expect, it } from "vitest"
import type { ProjectListEntry } from "@/types/api"
import { canProject, projectMatches, type ProjectPermission } from "./permissions"

const actions: ProjectPermission[] = ["read", "editTodo", "deleteTodo", "sprint", "editProject", "manageProject", "aiChat", "aiGenerate", "aiPlan", "aiSummary", "aiEstimate", "aiStandup", "manageTeam"]

describe("project permissions", () => {
    it.each([
        ["owner", [true, true, true, true, true, true, true, true, true, true, true, true, true]],
        ["admin", [true, true, true, true, true, false, true, true, true, true, true, true, true]],
        ["member", [true, true, false, false, false, false, true, true, false, false, true, true, false]],
        [undefined, actions.map(() => false)],
        ["unknown", actions.map(() => false)],
    ])("maps %s without granting a default role", (role, expected) => {
        expect(actions.map((action) => canProject(role, action, true))).toEqual(expected)
    })

    it("requires verified email even for the owner to manage a team", () => {
        expect(canProject("owner", "manageTeam")).toBe(false)
        expect(canProject("owner", "read")).toBe(true)
    })

    it("filters by per-project role even when project keys match", () => {
        const base: ProjectListEntry = {
            id: "1", name: "One", key: "SAME", description: "",
            createdAt: "", updatedAt: "",
            stats: { backlogCount: 0, activeSprint: null, totalTodos: 0 },
        }
        const owned: ProjectListEntry = { ...base, role: "owner" }
        const shared: ProjectListEntry = { ...base, id: "2", name: "Two", role: "member" }
        expect([owned, shared, base].filter((p) => projectMatches(p, "owned", "same"))).toEqual([owned])
        expect([owned, shared, base].filter((p) => projectMatches(p, "shared", "same"))).toEqual([shared])
        expect(canProject(shared.role, "manageProject")).toBe(false)
    })
})