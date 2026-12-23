import { describe, expect, it, vi } from "vitest"
import { MoveCancelled, MoveProjection, TodoMoveQueue } from "./todoMoveQueue"

function deferred() {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((complete, fail) => {
        resolve = complete
        reject = fail
    })
    return { promise, resolve, reject }
}

describe("todo move queue", () => {
    it("starts the next request for a task only after the previous request succeeds", async () => {
        const queue = new TodoMoveQueue()
        const firstResponse = deferred()
        const firstSend = vi.fn(() => firstResponse.promise)
        const secondSend = vi.fn(async () => {})
        const refresh = vi.fn(async () => {})

        const first = queue.run("a", firstSend, refresh)
        const second = queue.run("a", secondSend, refresh)
        await vi.waitFor(() => expect(firstSend).toHaveBeenCalledOnce())
        expect(secondSend).not.toHaveBeenCalled()

        firstResponse.resolve()
        await Promise.all([first, second])
        expect(secondSend).toHaveBeenCalledOnce()
        expect(refresh).toHaveBeenCalledOnce()
    })

    it("cancels dependent requests after a failure and waits for refresh before retry", async () => {
        const queue = new TodoMoveQueue()
        const response = deferred()
        const synchronized = deferred()
        const refresh = vi.fn(() => synchronized.promise)
        const dependent = vi.fn(async () => {})
        const failure = new Error("move rejected")

        const first = queue.run("a", () => response.promise, refresh)
        const second = queue.run("a", dependent, refresh)
        const third = queue.run("a", dependent, refresh)
        const results = Promise.allSettled([first, second, third])
        response.reject(failure)

        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce())
        expect(queue.isSynchronizing("a")).toBe(true)
        await expect(queue.run("a", dependent, refresh)).rejects.toBeInstanceOf(MoveCancelled)
        expect(dependent).not.toHaveBeenCalled()

        synchronized.resolve()
        const [failed, ...cancelled] = await results
        expect(failed).toEqual({ status: "rejected", reason: failure })
        for (const result of cancelled) {
            expect(result).toEqual({ status: "rejected", reason: expect.any(MoveCancelled) })
        }
        await queue.run("a", dependent, refresh)
        expect(dependent).toHaveBeenCalledOnce()
    })

    it("runs different tasks concurrently and rolls back only the failed chain", async () => {
        const queue = new TodoMoveQueue()
        const view = new MoveProjection({ a: "todo", b: "todo" })
        const aResponse = deferred()
        const bResponse = deferred()
        const refresh = vi.fn(async () => {})
        const aSend = vi.fn(() => aResponse.promise)
        const bSend = vi.fn(() => bResponse.promise)
        const queuedSend = vi.fn(async () => {})

        const a = queue.run("a", aSend, refresh, () => view.add("a", (tasks) => ({ ...tasks, a: "in_progress" })))
        const b = queue.run("b", bSend, refresh, () => view.add("b", (tasks) => ({ ...tasks, b: "in_progress" })))
        const queued = queue.run("a", queuedSend, refresh, () => view.add("a", (tasks) => ({ ...tasks, a: "in_review" })))
        const results = Promise.allSettled([a, b, queued])
        expect(view.current).toEqual({ a: "in_review", b: "in_progress" })
        await vi.waitFor(() => {
            expect(aSend).toHaveBeenCalledOnce()
            expect(bSend).toHaveBeenCalledOnce()
        })

        aResponse.reject(new Error("move rejected"))
        await vi.waitFor(() => expect(view.current).toEqual({ a: "todo", b: "in_progress" }))
        expect(queuedSend).not.toHaveBeenCalled()
        expect(refresh).not.toHaveBeenCalled()
        bResponse.resolve()
        await results
        expect(view.current).toEqual({ a: "todo", b: "in_progress" })
        expect(refresh).toHaveBeenCalledOnce()
    })

    it("keeps a confirmed move when a later move for that task fails", () => {
        const view = new MoveProjection("todo")
        const first = view.add("a", () => "in_progress")
        const next = view.add("a", () => "in_review")
        first(false)
        next(true)
        expect(view.current).toBe("in_progress")
        expect(view.idle).toBe(true)
    })
})
