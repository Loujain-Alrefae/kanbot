import { afterEach, describe, expect, it, vi } from "vitest"
import { captureInvitationLink, clearInvitation, currentInvitation, subscribeToInvitation } from "./link"

const proof = "x".repeat(43)
afterEach(clearInvitation)

describe("invitation link", () => {
    it("replaces the history entry with a clean path and keeps the fragment in memory", () => {
        const history = { state: { idx: 2 }, replaceState: vi.fn() }
        const changed = vi.fn()
        const stop = subscribeToInvitation(changed)
        captureInvitationLink({ pathname: "/invitations/view", hash: "#token=" + proof }, history)
        expect(history.replaceState).toHaveBeenCalledWith(history.state, "", "/invitations/view")
        expect(currentInvitation()).toBe(proof)
        clearInvitation()
        expect(currentInvitation()).toBeNull()
        expect(changed).toHaveBeenCalledTimes(2)
        stop()
    })

    it("cleans malformed fragments without keeping a credential", () => {
        const history = { state: null, replaceState: vi.fn() }
        captureInvitationLink({ pathname: "/invitations/view", hash: "#token=" + proof + "&token=" + proof }, history)
        expect(currentInvitation()).toBeNull()
        expect(history.replaceState).toHaveBeenCalledOnce()
        captureInvitationLink({ pathname: "/login", hash: "#token=" + proof }, history)
        expect(history.replaceState).toHaveBeenCalledOnce()
    })
})
