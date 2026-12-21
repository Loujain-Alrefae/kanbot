import assert from "node:assert/strict"
import { startAuthFixture } from "./auth-fixture.mjs"
import { connection, devtools, login, openPage, until } from "./browser-fixture.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startAuthFixture({ permissionDemo: true })
const team = "/projects/" + projects.team.id
const pages = []
let browser

async function absent(page, label) {
    assert.equal(await page.evaluate("document.body.innerText.includes(" + JSON.stringify(label) + ")"), false, label)
}

async function signIn(role) {
    const page = await openPage(browser)
    pages.push(page)
    await page.navigate("/login")
    await login(page, actors[role].email, projectPassword)
    return page
}

try {
    const { webSocketDebuggerUrl } = await (await fetch(devtools + "/json/version")).json()
    browser = await connection(webSocketDebuggerUrl)
    for (const role of ["owner", "admin", "member"]) {
        const page = await signIn(role)
        await page.navigate(team + "/members")
        await page.text("4 team members")
        if (role === "member") {
            await absent(page, "Invite Member")
            await absent(page, "Pending Invitations")
        } else {
            await page.text("Invite Member")
            await page.click("Pending Invitations")
            await page.text("admin-pending@example.test")
            if (role === "owner") await page.text("owner-pending@example.test")
            else await absent(page, "owner-pending@example.test")
        }
        await page.screenshot(process.env["M431_" + role.toUpperCase()])
        await page.navigate(team + "/sprints/" + fixture.demo.saved)
        await page.text("Demo sprint summary")
        if (role !== "member") {
            await page.text("Regenerate")
            continue
        }
        await absent(page, "Regenerate")
        assert.equal(page.count("/api/sprints/" + fixture.demo.saved + "/ai/summary", "POST"), 0)
        await page.navigate(team + "/sprints/" + fixture.demo.empty)
        await page.text("There is not enough sprint activity to evaluate performance.")
        await absent(page, "over-committed")
        await page.navigate(team + "/sprints/" + fixture.demo.unsummarized)
        await page.text("No sprint summary has been generated yet.")
        await absent(page, "Generate summary")
        await page.navigate(team + "/backlog")
        await page.text("Review acceptance criteria")
        await absent(page, "Plan sprint")
        await page.navigate(team + "/board")
        await page.text("Estimate notification settings")
        await page.click("View summary")
        await page.text("No sprint summary has been generated yet.")
        assert.equal(page.count("/api/sprints/" + fixture.demo.active + "/ai/summary", "POST"), 0)
        await page.press("Escape")
        await page.click("Ask AI")
        await page.click("Daily stand-up")
        const chat = await until(() => page.response("/api" + team + "/ai/chat").catch(() => undefined), "stand-up response")
        assert.match(chat.message.content, /Yesterday.*Today.*Blockers/s)
        assert.match(chat.message.content, /Estimate notification settings/)
        await page.press("Escape")
        await page.click("Estimate notification settings")
        await page.click("Estimate with AI")
        await page.text("Suggested: 3 pts")
        await page.click("Apply")
        await page.width(320)
        await page.screenshot(process.env.M431_MOBILE)
    }
    console.log("M4.3.1 browser permissions, summaries, estimation and stand-up passed")
} finally {
    await Promise.allSettled(pages.map((page) => page.close()))
    browser?.close()
    await fixture.stop()
}
