import assert from "node:assert/strict"
import { legacy } from "./auth-fixture.mjs"
import { connection, devtools, login, openPage, until } from "./browser-fixture.mjs"
import { fixtureRequest, fixtureRoutes, invitationAccounts, inviteLink, readCode, startInvitationFixture } from "./invitation-fixture.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startInvitationFixture()
const pages = []
let browser

async function pageAt(url) {
    const page = await openPage(browser)
    pages.push(page)
    await page.navigate(url)
    return page
}

async function safe(page, url) {
    const secret = new URLSearchParams(new URL(url).hash.slice(1)).get("token")
    assert.ok(secret, "The mock invitation must contain a fragment credential")
    await page.wait("location.hash === '' && document.body !== null", "clean invitation address")
    await page.tokenIsAbsent(secret)
    assert.equal(await page.evaluate("document.referrer.includes(" + JSON.stringify(secret) + ")"), false)
    assert.equal(await page.evaluate("document.cookie.length"), 0)
    assert.equal(await page.evaluate("document.body.innerText.includes(" + JSON.stringify(secret) + ")"), false)
}

async function received(page) {
    await page.wait("location.pathname === '/invitations/received'", "received route")
    await page.text("Accept Invitation")
}

async function forbiddenProject(page, route = fixtureRoutes.team) {
    assert.equal((await fixtureRequest("GET", route, await page.session())).status, 404)
}

try {
    const chrome = await (await fetch(devtools + "/json/version")).json()
    browser = await connection(chrome.webSocketDebuggerUrl)
    const existing = inviteLink(fixture.inbox, invitationAccounts.existing, 1)
    const expired = inviteLink(fixture.inbox, invitationAccounts.existing, 0)
    const fresh = inviteLink(fixture.inbox, invitationAccounts.newUser)
    const legacyValid = inviteLink(fixture.inbox, legacy.email, 0)
    const revoked = inviteLink(fixture.inbox, legacy.email, 1)

    const guest = await pageAt(existing)
    await guest.text("Project invitation")
    await safe(guest, existing)
    assert.equal(guest.count("/api/me/invitations/claim"), 0)
    await guest.reload()
    await guest.text("Reopen the invitation link from your email")
    await guest.navigate(existing)
    await guest.click("Log in")
    await login(guest, invitationAccounts.existing, projectPassword)
    await received(guest)
    await guest.text(projects.team.name)
    await safe(guest, existing)
    await forbiddenProject(guest)
    assert.equal(guest.count("/api/me/invitations/claim"), 1)
    await guest.reload()
    await received(guest)
    await guest.screenshot(process.env.M44_RECEIVED_SCREENSHOT)
    await guest.click("Accept Invitation", true)
    await guest.text("You have successfully joined the project.")
    assert.equal(guest.count("/api/me/invitations/" + fixture.direct + "/accept"), 1)
    await guest.click("Open project")
    await guest.wait("location.pathname.endsWith('/backlog')", "joined project opened")
    await guest.text("Member")
    await guest.navigate("/projects")
    await guest.click("Shared with Me")
    await guest.text(projects.team.name)

    await guest.navigate(expired)
    await guest.text("This invitation is unavailable")
    await safe(guest, expired)

    const wrong = await pageAt("/login")
    await login(wrong, actors.owner.email, projectPassword)
    await wrong.navigate(legacyValid)
    await wrong.text("This invitation is unavailable")
    await safe(wrong, legacyValid)
    assert.equal(await wrong.evaluate("document.body.innerText.includes('Team roadmap')"), false)
    await wrong.click("Switch account")
    await login(wrong, legacy.email, legacy.password)
    await wrong.text("Verify Email")
    await wrong.click("Verify Email")
    await wrong.click("Send verification code")
    const legacyCode = await until(() => readCode(fixture.inbox, legacy.email), "legacy Mock Email code")
    await wrong.fill("email-code", legacyCode)
    await wrong.click("Verify email")
    await wrong.text("Email verified")
    await wrong.click("Continue")
    await received(wrong)
    await forbiddenProject(wrong)
    await wrong.click("Decline Invitation", true)
    await wrong.text("Invitation declined.")
    await forbiddenProject(wrong)
    await wrong.navigate(legacyValid)
    await wrong.text("This invitation is unavailable")
    await wrong.navigate(revoked)
    await wrong.text("This invitation is unavailable")
    await forbiddenProject(wrong, fixtureRoutes.personal)

    const newcomer = await pageAt(fresh)
    await newcomer.width(360)
    await safe(newcomer, fresh)
    await newcomer.screenshot(process.env.M44_LINK_MOBILE_SCREENSHOT)
    await newcomer.click("Create account")
    await newcomer.fill("registration-name", "New teammate")
    await newcomer.fill("registration-email", invitationAccounts.newUser)
    await newcomer.fill("registration-password", projectPassword)
    await newcomer.fill("registration-confirm-password", projectPassword)
    await newcomer.click("Create account")
    const signup = await until(() => readCode(fixture.inbox, invitationAccounts.newUser), "registration Mock Email code")
    await newcomer.fill("email-code", signup)
    await newcomer.click("Verify & create account")
    await received(newcomer)
    await forbiddenProject(newcomer)
    await safe(newcomer, fresh)
    const unknownPath = "/api/me/invitations/" + fixture.fresh + "/accept"
    await newcomer.fault(unknownPath, "network", "Response")
    await newcomer.click("Accept Invitation", true)
    await newcomer.text("Project access is confirmed. The invitation response could not be verified.")
    assert.equal(newcomer.count(unknownPath), 1)
    await newcomer.stopIntercepting()
    await newcomer.click("Open project")
    await newcomer.text("Member")
    assert.equal(await newcomer.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)

    await guest.focus()
    await guest.navigate("/projects")
    await guest.click("Received Invitations")
    const pending = await fixtureRequest("GET", "/me/invitations", await guest.session())
    assert.equal(pending.status, 200, "The returning recipient still has an authenticated inbox")
    const { invitations } = await pending.json()
    assert.ok(invitations.some(({ id }) => id === fixture.received), "The preclaimed invitation remains pending")
    try { await guest.text(projects.personal.name) }
    catch {
        const observed = await guest.evaluate("({ path: location.pathname, headings: [...document.querySelectorAll('h1,h2')].map(e => e.textContent) })")
        throw new Error("Pending invitation did not render: " + JSON.stringify({ observed, inbox: guest.statuses("/api/me/invitations"), verification: guest.statuses("/api/auth/email-verification") }))
    }
    await guest.click("Decline Invitation")
    await guest.text("Invitation declined.")
    await guest.text("You have no pending invitations.")
    await forbiddenProject(guest, fixtureRoutes.personal)

    await guest.navigate(fixtureRoutes.team + "/backlog")
    await guest.text("Review acceptance criteria")
    await guest.click("Ask AI")
    await guest.fill("chat-input", "Question from the old membership")
    await guest.click("Send")
    await until(() => guest.response("/api" + fixtureRoutes.team + "/ai/chat").catch(() => undefined), "chat completion")
    const chatKey = "kanbot:chat:" + actors.outsider.id + ":" + projects.team.id
    await guest.wait("localStorage.getItem(" + JSON.stringify(chatKey) + ") !== null", "project chat persisted")
    await guest.press("Escape")
    await guest.click("Active Sprint")
    await guest.text("Current sprint")
    await guest.click("Sprints")
    await guest.text("Demo sprint")
    await guest.fault("/api" + fixtureRoutes.team + "/members", "hold", "Response", "GET")
    await guest.click("Members")
    await guest.waitForHeldRequest()
    const removal = await fixtureRequest("DELETE", fixtureRoutes.team + "/members/" + actors.outsider.id, fixture.ownerToken)
    assert.equal(removal.status, 204)
    await guest.evaluate("window.dispatchEvent(new Event('visibilitychange'))")
    await guest.wait("location.pathname === '/projects'", "redirect after membership removal")
    await guest.expectHeldResponseCanceled()
    await guest.stopIntercepting()
    await guest.text(fixture.privateProject.name)
    await guest.wait("localStorage.getItem(" + JSON.stringify(chatKey) + ") === null", "removed project's chat cleared")
    await guest.navigate(existing)
    await guest.text("This invitation is unavailable")
    await forbiddenProject(guest)

    await guest.navigate("/projects")
    await guest.clickAria("Account menu")

    await guest.click("Log out")
    await guest.text("Welcome back")
    await login(guest, actors.member.email, projectPassword)
    await guest.navigate("/invitations/received")
    await guest.text("You have no pending invitations.")
    await guest.navigate(fixtureRoutes.team + "/members")
    await guest.text("team members")
    assert.equal(await guest.evaluate("document.body.innerText.includes('Invite Member')"), false)

    const sibling = await guest.openSibling()
    pages.push(sibling)
    await sibling.fault("/api/me/invitations", "hold", "Response", "GET")
    await sibling.navigate("/invitations/received")
    await sibling.waitForHeldRequest()
    await guest.clickAria("Account menu")

    await guest.click("Log out")
    await sibling.text("Welcome back")
    await sibling.expectHeldResponseCanceled()
    await sibling.stopIntercepting()
    assert.equal(await sibling.session(), null)
    console.log("Invitation browser integration passed: guest and OTP continuations, switch, explicit decisions, safe links, reconciliation and cache isolation.")
} finally {
    await Promise.allSettled(pages.map((page) => page.close()))
    browser?.close()
    await fixture.stop()
}
