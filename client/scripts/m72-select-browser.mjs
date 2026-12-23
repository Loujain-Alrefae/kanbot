import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { startPreview } from "./m72-preview.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startPreview({ clientPort: 4817, apiPort: 4818 })
const project = "/projects/" + projects.team.id
const screenshots = new URL("../screenshots/", import.meta.url)
const pages = []
let browser
try {
    const { connection, devtools, login, openPage, until } = await import("./browser-fixture.mjs")
    const { webSocketDebuggerUrl } = await until(async () => (await fetch(devtools + "/json/version").catch(() => undefined))?.json(), "Chrome")
    browser = await connection(webSocketDebuggerUrl)
    async function signIn(actor) {
        const page = await openPage(browser)
        pages.push(page)
        await page.navigate("/login")
        await login(page, actor.email, projectPassword)
        return page
    }
    const option = (label) => "[...document.querySelectorAll('[data-slot=select-content][data-open] [role=option]')].find(o => o.textContent.trim() === " + JSON.stringify(label) + ")"
    async function pick(page, field, label) {
        await page.clickAria(field)
        await page.wait("Boolean(" + option(label) + ")", label)
        await page.evaluate(option(label) + ".click()")
    }
    async function assertSelection(page, field, label) {
        await page.wait("document.querySelector('[aria-label=" + JSON.stringify(field) + "]')?.textContent.includes(" + JSON.stringify(label) + ")", field + " selected value")
    }

    const owner = await signIn(actors.owner)
    await owner.navigate(project + "/backlog")
    await owner.text("Draft release notes")
    assert.equal(await owner.evaluate("document.body.innerText.includes('Add multiple todos')"), false)
    await owner.wait("Boolean(document.getElementById(\'quick-create-input\'))", "quick-create input")
    await owner.evaluate("document.getElementById(\'quick-create-input\').focus()")
    await owner.insertText("Fixture single todo")
    await owner.evaluate("document.getElementById(\'quick-create-input\').form.requestSubmit()")
    await owner.text("Fixture single todo")
    await owner.click("Generate todos with AI")
    await owner.fill("ai-feature", "Prepare a fixture release validation checklist")
    await owner.fill("ai-count", "2")
    await owner.click("Generate")
    await owner.click("Add 2 selected to backlog")
    const bulkPath = "/api" + project + "/todos/bulk"
    await until(() => owner.statuses(bulkPath).some(({ status }) => status >= 200 && status < 300), "AI bulk save")
    await mkdir(screenshots, { recursive: true })
    await owner.clickAria("Filter by assignee")
    await owner.wait("Boolean(" + option("All assignees") + ")", "desktop dropdown")
    await owner.screenshot(new URL("select-desktop-light.png", screenshots))
    await owner.evaluate("document.documentElement.classList.add('dark')")
    await owner.screenshot(new URL("select-desktop-dark.png", screenshots))
    await owner.evaluate("document.documentElement.classList.remove('dark')")
    await owner.key("Escape", 27)
    await owner.wait("document.activeElement?.getAttribute('aria-label') === 'Filter by assignee'", "keyboard focus restored")
    await pick(owner, "Filter by priority", "Urgent")
    await owner.text("No todos match your filters")
    await pick(owner, "Filter by priority", "All priorities")
    await pick(owner, "Filter by assignee", "Unassigned")
    await owner.text("Fixture single todo")
    await owner.wait("!document.body.innerText.includes('Overdue review')", "assignee filter excludes assigned todos")
    await pick(owner, "Filter by assignee", "All assignees")
    await owner.click("Fixture single todo")
    await pick(owner, "Assignee", "member")
    await assertSelection(owner, "Assignee", "member")
    await pick(owner, "Assignee", "admin")
    await assertSelection(owner, "Assignee", "admin")
    await pick(owner, "Assignee", "Unassigned")
    await assertSelection(owner, "Assignee", "Unassigned")
    await owner.key("Escape", 27)
    await owner.wait("!document.querySelector('[role=dialog][data-open]')", "task dialog closes")
    await owner.width(320, true)
    await owner.clickAria("Filter by assignee")
    await owner.wait("Boolean(" + option("Assigned to me") + ")", "mobile dropdown")
    assert.equal(await owner.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    assert.equal(await owner.evaluate("(() => {const r = document.querySelector('[data-slot=select-content][data-open]').getBoundingClientRect();return r.left >= 0 && r.right <= innerWidth})()"), true)
    await owner.screenshot(new URL("select-mobile-light.png", screenshots))
    await owner.evaluate("document.documentElement.classList.add('dark')")
    await owner.screenshot(new URL("select-mobile-dark.png", screenshots))
    await owner.key("Escape", 27)
    const admin = await signIn(actors.admin)
    await admin.navigate(project + "/board")
    await pick(admin, "Filter by assignee", "Assigned to me")
    await admin.text("Review team roadmap")
    assert.equal(await admin.evaluate("document.body.innerText.includes('Confirm release checklist')"), false)
    await admin.text("Clear the assignee filter to reorder")
    await admin.click("Review team roadmap")
    await pick(admin, "Assignee", "member")
    await assertSelection(admin, "Assignee", "member")
    const member = await signIn(actors.member)
    await member.navigate(project + "/backlog")
    await member.click("Fixture single todo")
    assert.equal(await member.evaluate("Boolean(document.querySelector('[aria-label=Assignee]'))"), false)
    await member.click("Assign to me")
    await member.text("Release assignment")
    console.log("Chrome passed: shared selects, keyboard, dialogs, priority and assignee filters, create, reassign and clear, owner/admin/member, filtered movement fence and 320px screenshots.")
} finally {
    for (const page of pages.reverse()) await page.close().catch(() => undefined)
    browser?.close()
    await fixture.stop()
}
