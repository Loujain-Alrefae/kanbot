import { apiOrigin, legacy, startAuthFixture } from "./auth-fixture.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

export const invitationAccounts = {
    existing: actors.outsider.email,
    newUser: "m44-new@example.test",
    legacy: legacy.email,
}

export const fixtureRoutes = {
    team: "/projects/" + projects.team.id,
    personal: "/projects/" + projects.personal.id,
}

export async function fixtureRequest(method, path, token, body) {
    return fetch(apiOrigin + "/api" + path, {
        method, headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    })
}

export function inviteLink(inbox, email, index = -1) {
    return inbox.messages.filter((message) => message.recipient.email === email && message.subject === "Kanbot project invitation")
        .at(index)?.text.match(/View Invitation: (http[^\s]+)/)?.[1]
}

export function readCode(inbox, email) {
    return inbox.messages.findLast((message) => message.recipient.email === email)
        ?.text.match(/Verification code: ([0-9]{6})/)?.[1]
}

async function expect(method, path, status, token, body) {
    const response = await fixtureRequest(method, path, token, body)
    if (response.status !== status) throw new Error("Invitation fixture: " + method + " " + path + " returned " + response.status)
    return response.json()
}

async function waitForLink(inbox, email, index) {
    for (let attempt = 0; attempt < 160; attempt++) {
        const url = inviteLink(inbox, email, index)
        if (url) return url
        await new Promise((resolve) => setTimeout(resolve, 125))
    }
    throw new Error("Mock invitation was not delivered")
}

export async function startInvitationFixture() {
    const fixture = await startAuthFixture({ permissionDemo: true, invitationDemo: true })
    try {
        const login = async (email) => expect("POST", "/auth/login", 200, null, { email, password: projectPassword })
        const owner = await login(actors.owner.email)
        const admin = await login(actors.admin.email)
        const existing = await login(invitationAccounts.existing)
        async function invite(project, token, email) {
            const { invitation } = await expect("POST", project + "/invitations", 201, token, { email, role: "member" })
            return invitation.id
        }
        const direct = await invite(fixtureRoutes.team, owner.token, invitationAccounts.existing)
        await waitForLink(fixture.inbox, invitationAccounts.existing, 1)
        const received = await invite(fixtureRoutes.personal, admin.token, invitationAccounts.existing)
        const claimed = await waitForLink(fixture.inbox, invitationAccounts.existing, 2)
        await expect("POST", "/me/invitations/claim", 200, existing.token, {
            token: new URLSearchParams(new URL(claimed).hash.slice(1)).get("token"),
        })
        const fresh = await invite(fixtureRoutes.team, owner.token, invitationAccounts.newUser)
        await waitForLink(fixture.inbox, invitationAccounts.newUser, 0)
        const legacyInvite = await invite(fixtureRoutes.team, owner.token, invitationAccounts.legacy)
        await waitForLink(fixture.inbox, invitationAccounts.legacy, 0)
        const revoked = await invite(fixtureRoutes.personal, admin.token, invitationAccounts.legacy)
        await waitForLink(fixture.inbox, invitationAccounts.legacy, 1)
        await expect("POST", fixtureRoutes.personal + "/invitations/" + revoked + "/revoke", 200, admin.token)
        const { project: privateProject } = await expect("POST", "/projects", 201, existing.token, { name: "Separate workspace" })
        return { ...fixture, ownerToken: owner.token, direct, received, fresh, legacyInvite, privateProject }
    } catch (error) {
        await fixture.stop()
        throw error
    }
}
