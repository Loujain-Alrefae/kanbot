import { describe, expect, it } from "vitest"
import { allowedTargets, canMoveBetween } from "./board"
import type { TodoStatus } from "@/types/api"

describe("board movement policy", () => {
    it.each<[TodoStatus, TodoStatus, boolean]>([
        ["todo", "in_progress", true],
        ["in_progress", "todo", true],
        ["in_progress", "in_review", true],
        ["in_review", "in_progress", true],
        ["in_review", "done", true],
        ["done", "in_review", true],
        ["in_progress", "done", false],
        ["done", "in_progress", false],
        ["todo", "in_review", false],
        ["in_review", "todo", false],
        ["in_review", "in_review", true],
        ["todo", "done", false],
        ["done", "todo", false],
        ["todo", "todo", true],
        ["in_progress", "in_progress", true],
        ["done", "done", true],
    ])("%s to %s is allowed: %s", (from, to, allowed) => {
        expect(canMoveBetween(from, to)).toBe(allowed)
    })

    it("lists both neighboring columns for an in-progress task", () => {
        expect(allowedTargets("in_progress")).toEqual(["todo", "in_review"])
    })
})
