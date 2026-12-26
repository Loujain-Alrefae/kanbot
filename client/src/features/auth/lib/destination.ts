const base = "https://kanbot.invalid"
const route = /^\/(?:projects(?:\/[^/]+(?:\/(?:backlog|board|members|sprints(?:\/[^/]+)?))?)?|profile|verify-email|invitations\/(?:view|received))\/?$/

export function safeAuthDestination(value: string | null | undefined) {
    if (!value?.startsWith("/") || value.startsWith("//") || value.includes("\\") || Array.from(value).some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) return null

    try {
        const url = new URL(value, base)
        if (url.origin !== base || !route.test(url.pathname) || /%(?:2f|5c|25|00)/i.test(url.pathname)) return null
        return url.pathname.startsWith("/projects") ? url.pathname + url.search : url.pathname
    } catch {
        return null
    }
}

export function authLink(path: "/login" | "/register", destination?: string | null) {
    const safe = safeAuthDestination(destination)
    return safe ? path + "?" + new URLSearchParams({ redirect: safe }).toString() : path
}
