import { describe, expect, it } from "vitest"
import { createQueryClient } from "./queryClient"
import { ApiError } from "@/api/client"

describe("confirmed project access loss", () => {
    it("cancels late requests and removes only the keys scoped to the removed project", async () => {
        const cache = createQueryClient()
        const list = (ids: string[]) => cache.fetchQuery({
            queryKey: ["projects"], staleTime: 0, queryFn: async () => ids.map((id) => ({ id, role: "member" })),
        })
        await list(["gone", "kept"])
        let release!: (value: string) => void
        const resource = ["todo", "gone", "resource"]
        const inFlight = cache.fetchQuery({ queryKey: resource, queryFn: () => new Promise<string>((resolve) => { release = resolve }) }).catch(() => undefined)
        cache.setQueryData(["sprints", "gone", "board", "active"], { data: "gone" })
        cache.setQueryData(["members", "gone"], ["gone"])
        cache.setQueryData(["todos", "kept", "backlog"], ["keep"])
        await expect(cache.fetchQuery({
            queryKey: ["projects"], retry: false, queryFn: async () => { throw new ApiError(503, "DOWN", "temporary") },
        })).rejects.toThrow("temporary")
        expect(cache.getQueryData(["members", "gone"])).toEqual(["gone"])
        await list(["kept"])
        release("late")
        await inFlight
        expect(cache.getQueryState(resource)).toBeUndefined()
        expect(cache.getQueryState(["members", "gone"])).toBeUndefined()
        expect(cache.getQueryState(["sprints", "gone", "board", "active"])).toBeUndefined()
        expect(cache.getQueryData(["todos", "kept", "backlog"])).toEqual(["keep"])
    })
})
