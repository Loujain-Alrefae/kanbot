import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { startPreview } from "./m72-preview.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startPreview({ clientPort: 4821, apiPort: 4822 })
let browser
let page
try {
    const { connection, devtools, login, openPage, until } = await import("./browser-fixture.mjs")
    const version = await until(async () => (await fetch(devtools + "/json/version").catch(() => undefined))?.json(), "Chrome")
    browser = await connection(version.webSocketDebuggerUrl)
    page = await openPage(browser)
    const project = "/projects/" + projects.team.id
    await page.navigate("/login")
    await login(page, actors.member.email, projectPassword)
    await page.navigate(project + "/board")
    await page.text("Confirm release checklist")
    await page.clickAria("Filter by assignee")
    await page.wait("Boolean(document.querySelector('[data-slot=select-content][data-open] [role=option]'))", "styled assignee select")
    await page.evaluate("[...document.querySelectorAll('[role=option]')].find(o => o.textContent.trim() === 'Assigned to me').click()")
    await page.text("Clear the assignee filter")
    assert.equal(await page.evaluate("document.body.innerText.includes('Review team roadmap')"), false)
    await page.clickAria("Notifications")
    await page.text("A task has been assigned to you.")
    await mkdir(new URL("../screenshots/", import.meta.url), { recursive: true })
    await page.screenshot(new URL("../screenshots/notifications-desktop.png", import.meta.url))
    await page.width(320, true)
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await page.screenshot(new URL("../screenshots/notifications-mobile.png", import.meta.url))
    await page.evaluate("document.documentElement.classList.add('dark')")
    await page.screenshot(new URL("../screenshots/notifications-mobile-dark.png", import.meta.url))
    const gear = 'document.querySelector(\'[aria-label="Notification settings"]\')'
    const section = 'document.querySelector(\'[aria-labelledby="email-preferences"]\')'
    async function focusGear() {
        await page.wait("Boolean(" + gear + ")", "settings gear")
        await page.evaluate("Promise.all(" + gear + ".closest('[role=dialog]').getAnimations().map(animation => animation.finished))")
        await page.evaluate(gear + ".focus()")
        await page.wait("document.activeElement === " + gear, "keyboard focus on settings gear")
    }
    async function expectPreferences() {
        await page.wait("location.pathname === '/profile' && !document.querySelector('[role=dialog][data-open]')", "Profile with notification dialog closed")
        await page.wait(section + "?.hasAttribute('data-highlighted') && document.activeElement === " + section, "focused and highlighted preferences")
        try {
            await page.wait("(() => { const r = " + section + ".getBoundingClientRect(); return scrollY > 0 && r.top >= -1 && r.bottom <= innerHeight + 1 })()", "preferences scrolled into view")
        } catch (error) {
            console.error(await page.evaluate("({ scrollY, innerHeight, section: " + section + ".getBoundingClientRect().toJSON() })"))
            throw error
        }
        await page.wait("document.querySelectorAll('[role=switch]').length === 4", "four preference switches")
    }
    await page.fault("/api/me/profile", "hold", "Request", "GET")
    await page.clickAria("Notification settings")
    await page.waitForHeldRequest()
    await page.wait("location.pathname === '/profile'", "Profile route while its response is held")
    assert.equal(await page.evaluate("Boolean(" + section + ")"), false)
    await page.stopIntercepting()
    await expectPreferences()
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await page.screenshot(new URL("../screenshots/notification-settings-mobile.png", import.meta.url))
    await page.wait("!" + section + ".hasAttribute('data-highlighted')", "temporary highlight clears")
    const routeEntry = await page.evaluate("[history.state?.key, performance.timeOrigin]")
    await page.evaluate("window.scrollTo(0, 0)")
    await page.clickAria("Notifications")
    await focusGear()
    await page.key(" ", 32)
    await expectPreferences()
    assert.deepEqual(await page.evaluate("[history.state?.key, performance.timeOrigin]"), routeEntry)
    await page.width(1440)
    await page.evaluate("document.documentElement.classList.remove('dark')")
    for (const route of ["/projects", project + "/backlog"]) {
        await page.navigate(route)
        await page.clickAria("Notifications")
        await focusGear()
        await page.key("Enter", 13)
        await expectPreferences()
    }
    await page.navigate(project + "/board")
    await page.evaluate("document.documentElement.classList.add('dark')")
    await page.clickAria("Notifications")
    await page.text("A task has been assigned to you.")
    await page.screenshot(new URL("../screenshots/notifications-desktop-dark.png", import.meta.url))
    await page.width(768)
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await page.click("Task assigned")
    await page.wait("location.search.includes('task=')", "notification task navigation")
    await page.text("Release assignment")
    await page.evaluate("document.querySelector('[role=dialog][data-open] [data-slot=dialog-close]').click()")
    await page.wait("!location.search.includes('task=')", "task dialog dismissal")
    await page.navigate("/profile")
    await page.text("Notification emails")
    const switchQuery = "document.querySelector('[role=switch]')"
    await page.wait(switchQuery + ".checked === true", "persisted assignment email preference")
    await page.evaluate(switchQuery + ".click()")
    await page.wait(switchQuery + ".checked === false", "confirmed saved preference")
    await page.reload()
    await page.wait(switchQuery + ".checked === false", "preference after reload")
    await page.navigate(project + "/backlog")
    await page.click("Draft release notes")
    await page.click("Assign to me")
    await page.wait("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Release assignment' && !b.disabled)", "confirmed self-assignment")
    await page.click("Release assignment")
    await page.text("Assign to me")
    await page.click("Close")
    const owner = await fixture.signIn("owner")
    const member = await fixture.signIn("member")
    await assert.rejects(fixture.assign(fixture.adminTask, actors.member.id, member), /403/)
    await fixture.assign(fixture.free, actors.member.id, owner)
    await until(async () => fixture.inbox.messages.some((item) => item.recipient.email === actors.member.email &&
        item.template?.type === "task_assigned"), "mock assignment delivery")
    // The existing worker polls every 30 seconds; seed dates are already in the current UTC windows.
    const reminderTypes = ["task_due_soon", "task_overdue", "sprint_ending_soon"]
    const deadline = Date.now() + 45_000
    while (!reminderTypes.every((type) => fixture.inbox.messages.some((item) => item.recipient.email === actors.member.email &&
        item.template?.type === type))) {
        if (Date.now() >= deadline) throw new Error("Mock reminder delivery did not finish")
        await new Promise((resolve) => setTimeout(resolve, 500))
    }
    await page.clickAria("Notifications")
    await page.text("Task due soon")
    await page.text("Task overdue")
    await page.click("Sprint ending soon")
    await page.wait("location.pathname.includes('/sprints/')", "sprint notification navigation")
    const assignmentMailCount = fixture.inbox.messages.filter((item) => item.recipient.email === actors.member.email &&
        item.template?.type === "task_assigned").length
    for (let index = 0; index < 26; index++) {
        const { todo } = await fixture.send(project + "/todos", "POST", { title: "Pagination fixture " + index }, owner)
        await fixture.assign(todo, actors.member.id, owner)
    }
    await page.reload()
    await page.clickAria("Notifications")
    await page.click("Load more")
    await page.wait("document.querySelectorAll('[role=dialog] li').length > 25", "second notification page")
    await page.click("Mark all as read")
    await page.wait("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Mark all as read' && b.disabled)", "confirmed read-all")
    assert.equal(fixture.inbox.messages.filter((item) => item.recipient.email === actors.member.email &&
        item.template?.type === "task_assigned").length, assignmentMailCount)
    assert.equal((await fixture.send("/me/notifications/unread-count", "GET", undefined, member)).count, 0)
    await page.press("Escape")
    await page.width(1440)
    await page.navigate("/profile")
    await page.clickAria("Account menu")
    await page.click("Log out")
    await page.wait("location.pathname === '/login'", "explicit logout")
    await login(page, actors.outsider.email, projectPassword)
    await page.fault("/api/me/notifications", "network", "Request", "GET")
    await page.clickAria("Notifications")
    await page.text("Could not load notifications. Retry")
    await page.stopIntercepting()
    await page.click("Could not load notifications. Retry")
    await page.text("No notifications yet.")
    await page.press("Escape")
    await page.navigate("/profile")
    await page.text("Notification emails")
    assert.equal(await page.evaluate("[...document.querySelectorAll('[role=switch]')].every(input => !input.checked)"), true)
    await page.navigate(project + "/backlog")
    await page.wait("location.pathname === '/projects'", "foreign project route rejected")
    const sibling = await page.openSibling()
    try {
        await sibling.navigate("/projects")
        await sibling.clickAria("Account menu")
        await page.fault("/api/me/notifications", "hold", "Request", "GET")
        await page.clickAria("Notifications")
        await page.waitForHeldRequest()
        await page.text("Loading notifications")
        await sibling.click("Log out")
        await page.wait("location.pathname === '/login'", "logout while notifications are pending")
        await page.expectHeldResponseCanceled()
        await page.stopIntercepting()
    } finally { await sibling.close() }
    await login(page, actors.member.email, projectPassword)
    await page.navigate(project + "/backlog")
    await page.text("Read assignment fixture")
    await fixture.send(project + "/members/" + actors.member.id, "DELETE", undefined, owner)
    await page.reload()
    await page.wait("location.pathname === '/projects'", "removed member cannot reopen project")
    await page.clickAria("Notifications")
    await page.text("No notifications yet.")
    console.log("Chrome passed: filtered board, notifications and pagination, read-all, mobile/tablet/desktop widths, task navigation, persistent preferences, claim/release, permission rejection, mock assignment delivery and account isolation.")
} finally {
    try { await page?.close() } finally { browser?.close(); await fixture.stop() }
}
