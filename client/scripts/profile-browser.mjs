import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { apiOrigin, legacy, startAuthFixture } from "./auth-fixture.mjs"
import { connection, devtools, login, openPage, until } from "./browser-fixture.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startAuthFixture({ teams: true })
const screenshots = process.env.KANBOT_M62_SCREENSHOTS
const quote = JSON.stringify
const pages = []
let browser

async function pageAt(url) {
    const page = await openPage(browser)
    pages.push(page)
    await page.navigate(url)
    return page
}

async function visibleButton(page, label) {
    const selector = quote('button[aria-label="' + label + '"]')
    const visible = "[...document.querySelectorAll(" + selector + ")].find(el => el.getClientRects().length)"
    await page.wait("Boolean(" + visible + ")", label)
    await page.evaluate(visible + ".click()")
}

async function checkTheme(page, theme, key) {
    const dark = theme === "dark"
    if (await page.evaluate("document.documentElement.classList.contains('dark')") !== dark) {
        await visibleButton(page, dark ? "Switch to dark mode" : "Switch to light mode")
    }
    await page.wait("document.documentElement.classList.contains('dark') === " + dark, theme + " theme")
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    if (screenshots) await page.screenshot(join(screenshots, key + "-" + theme + ".png"), true)
}

async function logout(page) {
    await visibleButton(page, "Account menu")
    await page.click("Log out")
    await page.wait("location.pathname === '/login'", "logout")
}

async function fillPassword(page, old, next, confirmation = next) {
    await page.fill("profile-currentPassword", old)
    await page.fill("profile-newPassword", next)
    await page.fill("profile-confirmation", confirmation)
}

try {
    if (screenshots) await mkdir(screenshots, { recursive: true })
    const { webSocketDebuggerUrl } = await (await fetch(devtools + "/json/version")).json()
    browser = await connection(webSocketDebuggerUrl)

    const page = await pageAt("/profile")
    await page.wait("location.pathname === '/login' && location.search.includes('profile')", "profile route authorization")
    assert.equal(await page.evaluate("document.querySelector('a[href=\"/privacy-policy/index.html\"]')?.textContent.trim()"), "Privacy Policy")
    const privacy = await pageAt("/privacy-policy/index.html")
    await privacy.text("Privacy Policy")
    await login(page, legacy.email, legacy.password)
    await page.focus()
    await page.text("Personal Information")
    await page.text("Unverified")
    await page.evaluate("document.querySelector('button[aria-label=\"Account menu\"]').focus()")
    await page.key("ArrowDown", 40)
    await page.wait("Boolean(document.querySelector('[role=menuitem][href=\"/profile\"]'))", "keyboard account menu")
    await page.key("Escape", 27)
    await page.wait("document.activeElement?.getAttribute('aria-label') === 'Account menu'", "keyboard focus restored")
    await page.key("ArrowDown", 40)
    await page.evaluate("document.querySelector('[role=menuitem][href=\"/profile\"]').focus()")
    await page.key("Enter", 13)
    await page.wait("!document.querySelector('[role=menuitem][href=\"/profile\"]')", "keyboard selected profile")

    await page.fault("/api/me/profile", "hold", "Request", "PATCH")
    assert.equal(await page.evaluate("document.getElementById('profile-name')"), null)
    await page.text("Owned Projects")
    await page.text("Shared Projects")
    await page.wait("Array.from(document.querySelectorAll('dd')).some(e=>e.previousElementSibling?.textContent==='Owned Projects' && e.textContent==='1')", "owned project count")
    await page.click("Edit Profile")
    await page.fill("profile-name", "Discard me")
    await page.click("Cancel")
    await page.text("Legacy owner")
    await page.click("Edit Profile")
    await page.fill("profile-name", "Mona Ahmad")
    await page.fill("profile-job", "Product Designer")
    await page.fill("profile-bio", "I design clear workflows for teams and help them ship work with confidence.")
    await page.click("Save Changes", true)
    await page.waitForHeldRequest()
    await page.text("Saving…")
    assert.equal(await page.evaluate("document.body.innerText.includes('Profile updated.')"), false)
    await page.stopIntercepting()
    await page.text("Profile updated.")
    assert.equal(page.count("/api/me/profile", "PATCH"), 1)
    await page.wait("document.querySelector('button[aria-label=\"Account menu\"]').textContent.includes('Mona Ahmad')", "updated account name")
    await page.wait("document.querySelector('button[aria-label=\"Account menu\"] span[aria-hidden]').textContent === 'MA'", "updated initials")

    await page.click("Verify email")
    await page.click("Send verification code")
    const otp = await until(() => fixture.inbox.messages.findLast((mail) => mail.recipient.email === legacy.email)
        ?.text.match(/Verification code: ([0-9]{6})/)?.[1], "mock OTP")
    await page.fill("email-code", otp)
    await page.click("Verify email")
    await page.text("Your account’s email address is verified.")
    await page.click("Continue")
    await page.wait("location.pathname === '/profile' && document.querySelector('#account-title')?.parentElement.textContent.includes('Verified') && !document.querySelector('#account-title')?.parentElement.textContent.includes('Unverified')", "profile verification refresh")
    await checkTheme(page, "light", "desktop")
    await checkTheme(page, "dark", "desktop")

    await page.width(390, true)
    await visibleButton(page, "Open menu")
    await visibleButton(page, "Account menu")
    await page.click("My Profile")
    await page.wait("!document.querySelector('[role=dialog]') && location.pathname === '/profile'", "mobile menu navigation")
    await checkTheme(page, "dark", "mobile")
    await checkTheme(page, "light", "mobile")

    await page.click("Edit Profile")
    await page.fill("profile-job", "")
    await page.fill("profile-bio", "")
    await page.click("Save Changes")
    await page.text("Profile updated.")
    const currentToken = await page.session()
    const snapshot = await (await fetch(apiOrigin + "/api/me/profile", { headers: { authorization: "Bearer " + currentToken } })).json()
    assert.equal(snapshot.profile.jobTitle, null)
    assert.equal(snapshot.profile.bio, null)

    const sibling = await page.openSibling()
    pages.push(sibling)
    await sibling.navigate("/profile")
    await sibling.text("Personal Information")
    await page.click("Change Password")
    await page.focus()
    await page.fill("profile-currentPassword", "discard")
    await page.key("Escape", 27)
    await page.wait("!document.querySelector('[role=dialog]')", "password dialog closes")
    await page.click("Change Password")
    assert.equal(await page.evaluate("document.getElementById('profile-currentPassword').value"), "")
    await fillPassword(page, legacy.password, "synthetic-m62-new-password", "different")
    await page.click("Change password")
    await page.text("The passwords do not match.")
    assert.equal(page.count("/api/me/change-password"), 0)
    await fillPassword(page, "incorrect synthetic password", "synthetic-m62-new-password")
    await page.click("Change password")
    await page.text("The current password is incorrect.")
    await visibleButton(page, "Show current password")
    assert.equal(await page.evaluate("document.getElementById('profile-currentPassword').type"), "text")
    await visibleButton(page, "Hide current password")
    assert.equal(await page.evaluate("document.getElementById('profile-currentPassword').type"), "password")
    await page.fault("/api/me/change-password", "rate-limit")
    await page.click("Change password")
    await page.text("Too many attempts.")
    await page.stopIntercepting()
    await fillPassword(page, legacy.password, "synthetic-m62-new-password")
    await page.click("Change password", true)
    await page.text("Password changed. Log in again with your new password.")
    await sibling.wait("location.pathname === '/login'", "other tab session cleared")
    assert.equal(await page.session(), null)
    const revoked = await fetch(apiOrigin + "/api/me/profile", { headers: { authorization: "Bearer " + currentToken } })
    assert.equal(revoked.status, 401)
    await login(page, legacy.email, "synthetic-m62-new-password")
    await page.wait("location.pathname === '/projects' && location.search === ''", "normal login after password change")

    await page.width(1440)
    await page.fault("/api/me/profile", "hold", "Request", "GET")
    await page.navigate("/profile")
    await page.waitForHeldRequest()
    await page.wait("Boolean(document.querySelector('[aria-label=\"Loading profile\"]'))", "profile loading")
    await sibling.navigate("/projects")
    await sibling.text("Fixture project")
    await logout(sibling)
    await page.wait("location.pathname === '/login'", "pending profile invalidated on logout")
    await page.stopIntercepting()
    await login(sibling, actors.owner.email, projectPassword)
    await page.navigate("/profile")
    await page.focus()
    await page.text("Personal Information")
    assert.equal(await page.evaluate("document.body.innerText.includes('Mona Ahmad')"), false)

    await page.navigate("/projects/" + projects.team.id + "/members")
    await page.text("3 team members")
    await visibleButton(page, "Account menu")
    await page.click("My Profile")
    await page.click("Edit Profile")
    await page.fill("profile-name", "ليلى أحمد")
    await page.click("Save Changes")
    await page.text("Profile updated.")
    await page.wait("document.querySelector('button[aria-label=\"Account menu\"] span[aria-hidden]').textContent === 'لأ'", "Arabic initials")
    await page.evaluate("history.back()")
    await page.wait("location.pathname.endsWith('/members')", "return to cached team")
    await page.text("ليلى أحمد")

    await page.fault("/api/me/profile", "missing", "Request", "GET")
    await page.navigate("/profile")
    await page.text("Profile isn’t available on this server")
    assert.ok(await page.session())
    await page.stopIntercepting()
    await page.click("Back to projects")
    await page.text("Team roadmap")

    const admin = await pageAt("/login")
    await login(admin, actors.admin.email, projectPassword)
    await admin.wait("location.pathname === '/projects'", "normal login lands in Projects")
    await visibleButton(admin, "Account menu")
    await admin.click("My Profile")
    const counts = (owned, shared) => "JSON.stringify(Array.from(document.querySelectorAll('#overview-title + a, #overview-title')).length) && JSON.stringify(Array.from(document.querySelectorAll('dd')).filter(e => /Projects$/.test(e.previousElementSibling?.textContent ?? '')).map(e => Number(e.textContent))) === " + quote(JSON.stringify([owned, shared]))
    await admin.wait(counts(1, 1), "admin owned and shared counts")
    const adminToken = await admin.session()
    const created = await fetch(apiOrigin + "/api/projects", {
        method: "POST",
        headers: { authorization: "Bearer " + adminToken, "content-type": "application/json" },
        body: JSON.stringify({ name: "Overview counter fixture", key: "COUNT", description: "" }),
    })
    assert.equal(created.status, 201)
    await admin.click("View All Projects")
    await admin.text("Overview counter fixture")
    await visibleButton(admin, "Account menu")
    await admin.click("My Profile")
    await admin.wait(counts(2, 1), "counts refresh after project creation")

    const ownerToken = await page.session()
    const removed = await fetch(apiOrigin + "/api/projects/" + projects.team.id + "/members/" + actors.admin.id, {
        method: "DELETE", headers: { authorization: "Bearer " + ownerToken },
    })
    assert.equal(removed.status, 204)
    await admin.click("View All Projects")
    await admin.text("Overview counter fixture")
    await visibleButton(admin, "Account menu")
    await admin.click("My Profile")
    await admin.wait(counts(2, 0), "shared count refresh after membership removal")

    for (const route of ["/profile", "/projects/" + projects.team.id + "/board",
        "/projects/" + projects.team.id + "/backlog", "/projects"]) {
        await page.navigate(route)
        await page.wait("location.pathname === " + quote(route), "starting route before logout")
        await logout(page)
        assert.equal(await page.evaluate("location.search"), "", route + " leaked a login destination")
        await login(page, actors.owner.email, projectPassword)
        await page.wait("location.pathname === '/projects' && location.search === ''", "normal login after logout")
    }
    console.log("M6.2 Chrome passed: protection, desktop/mobile light/dark, keyboard, forms, OTP, password, session isolation, team cache and legacy 404.")
} catch (error) {
    const view = pages[0]; if (view) console.log(await view.evaluate("JSON.stringify({path:location.pathname, focus:document.activeElement?.outerHTML.slice(0,200), menu:[...document.querySelectorAll('[data-slot^=dropdown-menu]')].map(e=>[e.tagName,e.getAttribute('role'),e.getAttribute('aria-expanded'),e.getAttribute('href')])})"));
    throw error
} finally {
    for (const page of pages.reverse()) await page.close().catch(() => undefined)
    browser?.close()
    await fixture.stop()
}
