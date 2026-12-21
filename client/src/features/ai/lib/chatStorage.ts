import { useAuthStore } from "@/store/auth.store"
import type { ChatMessage } from "@/types/api"

const PREFIX = "kanbot:chat:"
const MAX_STORED = 100

function isChatMessage(value: unknown): value is ChatMessage {
    if (typeof value !== "object" || value === null) return false
    const item = value as Record<string, unknown>
    return (item.role === "user" || item.role === "assistant") && typeof item.content === "string"
}

function userPrefix(userId: string) {
    return PREFIX + userId + ":"
}

export function loadChat(projectId: string, userId: string | undefined): ChatMessage[] {
    if (!userId) return []
    try {
        const raw = localStorage.getItem(userPrefix(userId) + projectId)
        if (!raw) return []
        const parsed: unknown = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter(isChatMessage) : []
    } catch {
        return []
    }
}

export function saveChat(projectId: string, userId: string | undefined, messages: ChatMessage[]) {
    if (!userId) return
    try {
        const key = userPrefix(userId) + projectId
        if (!messages.length) localStorage.removeItem(key)
        else localStorage.setItem(key, JSON.stringify(messages.slice(-MAX_STORED)))
    } catch {
        // Storage is full or blocked; chat history is optional.
    }
}

export function clearProjectChat(projectId: string, userId: string | undefined) {
    saveChat(projectId, userId, [])
}

export function pruneProjectChats(userId: string, accessible: ReadonlySet<string>) {
    const prefix = userPrefix(userId)
    try {
        for (let index = localStorage.length - 1; index >= 0; index--) {
            const key = localStorage.key(index)
            if (key?.startsWith(prefix) && !accessible.has(key.slice(prefix.length))) localStorage.removeItem(key)
        }
    } catch {
        // Storage may be disabled.
    }
}

useAuthStore.subscribe((state, previous) => {
    if (previous.user && previous.sessionVersion !== state.sessionVersion) {
        pruneProjectChats(previous.user.id, new Set())
    }
})
