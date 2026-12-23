import { fileURLToPath } from "node:url"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

export async function startPreview({ clientPort = 4797, apiPort = 4798 } = {}) {
    process.env.KANBOT_TEST_CLIENT_PORT = String(clientPort)
    process.env.KANBOT_TEST_API_PORT = String(apiPort)
    process.env.TASK_ASSIGNMENT = "true"
    process.env.TASK_REMINDERS_FROM = new Date().toISOString().slice(0, 10) + "T00:00:00.000Z"
    delete process.env.DATABASE_URL
    delete process.env.TEST_DATABASE_URL
    const { apiOrigin, browserOrigin, startAuthFixture } = await import("./auth-fixture.mjs")
    const fixture = await startAuthFixture({ teams: true })
    let vite
    const stop = async () => {
        try { await vite?.close() } finally { await fixture.stop() }
    }
    try {
        const { createServer } = await import("vite")
        process.env.VITE_API_URL = apiOrigin + "/api"
        vite = await createServer({
            root: fileURLToPath(new URL("../", import.meta.url)),
            server: { host: "127.0.0.1", port: clientPort, strictPort: true },
        })
        await vite.listen()
        async function send(path, method, body, token) {
            const response = await fetch(apiOrigin + "/api" + path, {
                method,
                headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
                body: body === undefined ? undefined : JSON.stringify(body),
            })
            if (!response.ok) throw new Error(method + " " + path + ": " + response.status)
            return response.status === 204 ? undefined : await response.json()
        }
        const signIn = async (role) => (await send("/auth/login", "POST", {
            email: actors[role].email, password: projectPassword,
        })).token
        const owner = await signIn("owner")
        const member = await signIn("member")
        const admin = await signIn("admin")
        await send("/me/notification-preferences", "PATCH", {
            task_assigned: true, task_due_soon: true, task_overdue: true, sprint_ending_soon: true,
        }, member)
        const project = "/projects/" + projects.team.id
        const today = new Date().toISOString().slice(0, 10)
        const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
        const { sprint } = await send(project + "/sprints", "POST", { name: "Release sprint" }, owner)
        await send("/sprints/" + sprint.id + "/start", "POST", { startDate: yesterday, endDate: today }, owner)
        const make = async (title, body = {}) => (await send(project + "/todos", "POST", { title, ...body }, owner)).todo
        const assign = (task, assigneeId, token = owner) => send("/todos/" + task.id + "/assignee", "PATCH", { assigneeId }, token)
        const done = await make("Read assignment fixture")
        await assign(done, actors.member.id)
        await send("/me/notifications/read-all", "POST", undefined, member)
        const assigned = await make("Confirm release checklist", { sprintId: sprint.id, dueDate: today })
        await assign(assigned, actors.member.id)
        const overdue = await make("Overdue review", { dueDate: yesterday })
        await assign(overdue, actors.member.id)
        const free = await make("Draft release notes")
        const adminTask = await make("Review team roadmap", { sprintId: sprint.id })
        await assign(adminTask, actors.admin.id, admin)
        return { ...fixture, stop, send, signIn, assign, browserOrigin, apiOrigin, assigned, free, adminTask }
    } catch (error) {
        await stop()
        throw error
    }
}
