export const invitationRoute = "/invitations/view"
export const receivedRoute = "/invitations/received"

let token: string | null = null
const listeners = new Set<() => void>()

export function subscribeToInvitation(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

export function currentInvitation() {
    return token
}

export function clearInvitation() {
    if (token === null) return
    token = null
    listeners.forEach((listener) => listener())
}

export function captureInvitationLink(location: Pick<Location, "pathname" | "hash">, history: Pick<History, "state" | "replaceState">) {
    if (location.pathname.toLowerCase().replace(/\/$/, "") !== invitationRoute || !location.hash) return
    const values = new URLSearchParams(location.hash.slice(1)).getAll("token")
    history.replaceState(history.state, "", location.pathname)
    token = values.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(values[0]) ? values[0] : null
    listeners.forEach((listener) => listener())
}
