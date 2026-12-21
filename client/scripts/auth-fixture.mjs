import { randomBytes } from "node:crypto"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

function loopbackOrigin(port, fallback) {
    const number = Number(port ?? fallback)
    if (!Number.isInteger(number) || number < 1024 || number > 65535) throw new Error("Invalid local fixture port")
    return "http://127.0.0.1:" + number
}
export const browserOrigin = loopbackOrigin(process.env.KANBOT_TEST_CLIENT_PORT, 4177)
export const apiOrigin = loopbackOrigin(process.env.KANBOT_TEST_API_PORT, 4178)
export const legacy = { name: "Legacy owner", email: "legacy-owner@example.test", password: "synthetic-legacy-password" }

export async function startAuthFixture({ teams = false, teamDemo = false, permissionDemo = false, invitationDemo = false } = {}) {
    teamDemo ||= permissionDemo
    const directory = await mkdtemp(join(tmpdir(), "kanbot-m41-auth-"))
    const file = join(directory, "fixture.json")
    const cleanup = async () => {
        const resolved = await realpath(directory)
        if (dirname(resolved) !== await realpath(tmpdir()) || !basename(resolved).startsWith("kanbot-m41-auth-")) {
            throw new Error("Unexpected temporary fixture directory")
        }
        await rm(resolved, { force: true, recursive: true })
    }
    Object.assign(process.env, {
        NODE_ENV: "test",
        DOTENV_CONFIG_PATH: join(directory, "unused.env"),
        STORAGE: "json",
        DATA_FILE: file,
        CLIENT_ORIGIN: browserOrigin,
        APP_PUBLIC_URL: browserOrigin,
        EMAIL_PROVIDER: "mock",
        EMAIL_FROM_ADDRESS: "kanbot@example.test",
        EMAIL_OTP_KEY: randomBytes(32).toString("base64url"),
        EMAIL_OUTBOX_KEY: randomBytes(32).toString("base64url"),
        JWT_SECRET: randomBytes(32).toString("hex"),
        AI_API_KEY: "",
    })
    let runtime
    try {
        const { initializeJsonStorage } = await import("../../server/dist/db/json-storage.js")
        const { hashPassword } = await import("../../server/dist/lib/password.js")
        const { prepareApplication } = await import("../../server/dist/composition.js")
        const { EmailService, MockEmailProvider } = await import("../../server/dist/email/provider.js")
        const { EmailRegistration } = await import("../../server/dist/email/registration.js")
        const { readEmailConfig } = await import("../../server/dist/email/config.js")
        const { runApplication } = await import("../../server/dist/http-lifecycle.js")
        const mock = new MockEmailProvider()
        const store = await initializeJsonStorage(file)
        const ownerId = "synthetic-m41-owner"
        const time = new Date().toISOString()
        try {
            const passwordHash = await hashPassword(legacy.password)
            await store.write({ kind: "registration", email: legacy.email }, (tx) => tx.insertUser({
                id: ownerId, email: legacy.email, name: legacy.name, passwordHash, createdAt: time,
            }))
            await store.write({ kind: "owner", ownerId }, (tx) => tx.insertProject({
                id: "synthetic-m41-project", userId: ownerId, name: "Fixture project", key: "FIX",
                description: "", nextTodoNumber: 1, nextSprintNumber: 1, createdAt: time, updatedAt: time,
            }))
            if (teams || teamDemo) {
                const { seedProjectFixtures } = await import("./project-fixture.mjs")
                await seedProjectFixtures(store, hashPassword, time, teamDemo)
            }
            if (invitationDemo) {
                const { ProjectTeams } = await import("../../server/dist/services/project-teams.js")
                const { invitationTtl } = await import("../../server/dist/db/project-team.js")
                const { createInvitationOutbox } = await import("../../server/dist/email/project-invitations.js")
                const { actors, projects } = await import("./project-fixture.mjs")
                const config = readEmailConfig(process.env, "test")
                const past = () => Date.now() - invitationTtl - 60_000
                const teamsService = new ProjectTeams(store, config.encryptionKey, past)
                await teamsService.invite(actors.admin.id, projects.personal.id, actors.outsider.email, "member")
                const outbox = createInvitationOutbox(store, new EmailService(mock, 2_000), config, past)
                try { await outbox.processOne() } finally { await outbox.close() }
            }
            const expired = new EmailRegistration(store, new EmailService(mock, 2_000),
                readEmailConfig(process.env, "test"), () => Date.now() - 16 * 60_000)
            await expired.startRegistration("expired-proof@example.test")
            await expired.processOne()
        } finally { await store.close() }

        runtime = runApplication(() => prepareApplication({
            dataFile: file, storage: "json", listen: { host: "127.0.0.1", port: Number(new URL(apiOrigin).port) }, testEmailProvider: mock,
        }))
        await runtime.ready
        let demo
        if (teamDemo) {
            const { seedTeamDemo } = await import("./project-fixture.mjs")
            demo = await seedTeamDemo(apiOrigin, permissionDemo)
        }
        return { inbox: mock, demo, stop: async () => { try { await runtime.shutdown() } finally { await cleanup() } } }
    } catch (error) {
        try { await runtime?.shutdown() } finally { await cleanup() }
        throw error
    }
}
