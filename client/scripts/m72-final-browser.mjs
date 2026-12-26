import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { startPreview } from "./m72-preview.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const phase = process.argv[2]
assert.ok(phase === "before" || phase === "after")
const fixture = await startPreview({ clientPort: 4861, apiPort: 4862 })
const screenshots = new URL("../screenshots/m72-final/", import.meta.url)
let browser
let page
try {
    const { connection, devtools, login, openPage, until } = await import("./browser-fixture.mjs")
    const version = await until(async () => (await fetch(devtools + "/json/version").catch(() => undefined))?.json(), "Chrome")
    browser = await connection(version.webSocketDebuggerUrl)
    page = await openPage(browser)
    await page.navigate("/login")
    await login(page, actors.member.email, projectPassword)
    await page.navigate("/projects/" + projects.team.id + "/board")
    await page.text("Confirm release checklist")
    await mkdir(screenshots, { recursive: true })

    for (const [layout, width] of [["desktop", 1440], ["mobile", 320]]) {
        await page.width(width, layout === "mobile")
        for (const theme of ["light", "dark"]) {
            const dark = await page.evaluate("document.documentElement.classList.contains('dark')")
            if (dark !== (theme === "dark")) {
                await page.evaluate("[...document.querySelectorAll('button[aria-label^=\"Switch to\"]')].find(button => button.offsetWidth).click()")
            }
            await delay(350)
            const buttons = await page.evaluate(`(() => {
                const theme = [...document.querySelectorAll('button[aria-label^="Switch to"]')].find(button => button.offsetWidth)
                const bell = document.querySelector('button[aria-label="Notifications"]')
                return [bell, theme].map(button => {
                    const style = getComputedStyle(button)
                    const icon = button.querySelector('svg').getBoundingClientRect()
                    const rect = button.getBoundingClientRect()
                    return [rect.width, rect.height, icon.width, icon.height, style.backgroundColor,
                        style.borderColor, style.borderRadius, style.padding, style.alignItems, style.justifyContent]
                })
            })()`)
            if (phase === "after") assert.deepEqual(...buttons)
            else console.log(layout, theme, "bell and theme styles", buttons)
            assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
            await page.screenshot(new URL(`${phase}-${layout}-${theme}.png`, screenshots))
        }
    }

    if (phase === "after") {
        const feed = "/api/me/notifications"
        const unread = feed + "/unread-count"
        await page.clickAria("Notifications")
        await page.text("A task has been assigned to you.")
        await delay(500)
        const initialFeed = page.count(feed, "GET")
        const initialUnread = page.count(unread, "GET")
        const assignments = "[...document.querySelectorAll('[role=dialog] li')].filter(item => item.textContent.includes('Task assigned')).length"
        const initialAssignments = await page.evaluate(assignments)
        const started = Date.now()
        const owner = await fixture.signIn("owner")
        await fixture.assign(fixture.free, actors.member.id, owner)
        while (page.count(feed, "GET") === initialFeed && Date.now() - started < 70_000) {
            assert.equal(await page.evaluate("document.visibilityState"), "visible")
            assert.equal(await page.evaluate("Boolean(document.querySelector('[role=dialog][data-open]'))"), true)
            await delay(1000)
        }
        const elapsed = Date.now() - started
        assert.ok(elapsed >= 58_000 && elapsed < 70_000, `Unexpected polling time: ${elapsed} ms`)
        assert.equal(page.count(feed, "GET"), initialFeed + 1)
        await until(() => page.count(unread, "GET") > initialUnread, "unread-count poll")
        await page.wait(assignments + " === " + (initialAssignments + 1),
            "new assignment arrives by polling")
        console.log(`Visible feed and unread count refreshed after ${elapsed} ms.`)

        await page.clickAria("Notification settings")
        const section = 'document.querySelector(\'[aria-labelledby="email-preferences"]\')'
        await page.wait("location.pathname === '/profile' && document.activeElement === " + section +
            " && " + section + "?.hasAttribute('data-highlighted')", "notification settings scroll and focus in Profile")
        await page.wait("document.querySelectorAll('[role=switch]').length === 4", "preferences loaded")
        await page.evaluate("document.querySelector('[role=switch]').click()")
        await page.wait("document.querySelector('[role=switch]')?.checked === false", "saved preference")
        await page.reload()
        await page.wait("document.querySelector('[role=switch]')?.checked === false", "preference after reload")
        console.log("Chrome passed: button styles at both widths and themes, assignment polling, settings navigation, and persisted preference.")
    }
} finally {
    try { await page?.close() } finally { browser?.close(); await fixture.stop() }
}
