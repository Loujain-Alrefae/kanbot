import { randomBytes } from "node:crypto"

export const projectPassword = "synthetic-project-password"
export const actors = Object.fromEntries(["owner", "admin", "member", "outsider"].map((role) => [
    role, { id: "m42-" + role, email: "m42-" + role + "@example.test", role },
]))
export const extra = { id: "m43-collaborator", email: "m43-collaborator@example.test", role: "member", name: "Collaborator" }
export const projects = {
    team: { id: "m42-team", ownerId: actors.owner.id, name: "Team roadmap" },
    personal: { id: "m42-personal", ownerId: actors.admin.id, name: "Personal roadmap" },
}

export async function seedProjectFixtures(store, hashPassword, time, teamDemo = false) {
    const passwordHash = await hashPassword(projectPassword)
    const issue = Date.parse(time) - 1000
    for (const actor of [...Object.values(actors), ...(teamDemo ? [extra] : [])]) {
        await store.write({ kind: "registration", email: actor.email, emailVerification: true }, async (tx) => {
            await tx.insertUser({ id: actor.id, email: actor.email, name: actor.name ?? actor.role, passwordHash, createdAt: time })
            await tx.saveEmailVerification({
                user_id: actor.id, email: actor.email, issued_at: issue, expires_at: issue + 3_600_000,
                verified_at: issue, window_start: issue, issue_count: 1, token_hash: null, session_hash: null,
                sealed_token: null, attempts: 0, delivery_status: "closed", next_attempt_at: issue, lease_until: null,
            })
        })
    }

    for (const project of Object.values(projects)) {
        await store.write({ kind: "owner", ownerId: project.ownerId }, (tx) => tx.insertProject({
            id: project.id, userId: project.ownerId, name: project.name, key: "SAME", description: "",
            nextTodoNumber: 1, nextSprintNumber: 1, createdAt: time, updatedAt: time,
        }))
    }
    await store.write({ kind: "project", ownerId: projects.team.ownerId, projectId: projects.team.id }, async (tx) => {
        for (const role of ["admin", "member"]) {
            await tx.addProjectMember({ projectId: projects.team.id, userId: actors[role].id, role, joinedAt: time })
        }
        if (teamDemo) {
            await tx.addProjectMember({ projectId: projects.team.id, userId: extra.id, role: "member", joinedAt: time })
            const expiresAt = issue - 1000
            await tx.insertInvitation({
                id: "m43-expired", projectId: projects.team.id, email: "expired-team@example.test",
                role: "member", inviterId: actors.owner.id, claimantId: null,
                tokenHash: randomBytes(32).toString("hex"), status: "expired",
                createdAt: expiresAt - 7 * 86400_000, expiresAt, resolvedAt: expiresAt,
            })
        }
    })
}

export async function seedTeamDemo(apiOrigin, permissionDemo = false) {
    async function post(path, body, token) {
        const response = await fetch(apiOrigin + "/api" + path, {
            method: "POST",
            headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
            body: JSON.stringify(body),
        })
        if (!response.ok) throw new Error("Could not seed the team demo (" + response.status + ")")
        return response.json()
    }
    const owner = await post("/auth/login", { email: actors.owner.email, password: projectPassword })
    const admin = await post("/auth/login", { email: actors.admin.email, password: projectPassword })
    const team = "/projects/" + projects.team.id
    await post(team + "/invitations", { email: "owner-pending@example.test", role: "admin" }, owner.token)
    await post(team + "/invitations", { email: "admin-pending@example.test", role: "member" }, admin.token)
    await post(team + "/todos", { title: "Review acceptance criteria" }, owner.token)
    const { sprint } = await post(team + "/sprints", { name: "Demo sprint" }, owner.token)
    await post("/sprints/" + sprint.id + "/start", {}, owner.token)
    if (!permissionDemo) {
        await post("/sprints/" + sprint.id + "/ai/summary", {}, owner.token)
        return
    }

    const past = "/sprints/" + sprint.id
    await post(team + "/todos", { title: "Publish completed checklist", sprintId: sprint.id, status: "done", storyPoints: 3 }, owner.token)
    await post(past + "/complete", {}, owner.token)
    await post(past + "/ai/summary", {}, owner.token)

    const { sprint: empty } = await post(team + "/sprints", { name: "Empty sprint" }, owner.token)
    await post("/sprints/" + empty.id + "/start", {}, owner.token)
    await post("/sprints/" + empty.id + "/complete", {}, owner.token)
    await post("/sprints/" + empty.id + "/ai/summary", {}, owner.token)

    const { sprint: unsummarized } = await post(team + "/sprints", { name: "Unwritten history" }, owner.token)
    await post("/sprints/" + unsummarized.id + "/start", {}, owner.token)
    await post("/sprints/" + unsummarized.id + "/complete", {}, owner.token)

    const { sprint: active } = await post(team + "/sprints", { name: "Current sprint" }, owner.token)
    await post("/sprints/" + active.id + "/start", {}, owner.token)
    await post(team + "/todos", { title: "Estimate notification settings", sprintId: active.id, status: "in_progress" }, owner.token)
    await post(team + "/todos", { title: "Check daily activity", sprintId: active.id, status: "done", storyPoints: 2 }, owner.token)

    const personal = "/projects/" + projects.personal.id
    await post(personal + "/todos", { title: "Personal roadmap task" }, admin.token)
    return { active: active.id, saved: sprint.id, empty: empty.id, unsummarized: unsummarized.id }
}
