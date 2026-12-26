import assert from "node:assert/strict"
import { apiOrigin, startAuthFixture, legacy } from "./auth-fixture.mjs"
import { connection, devtools, login, openPage, until } from "./browser-fixture.mjs"
import { actors, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startAuthFixture({ teams: true })
const teamPath = "/projects/" + projects.team.id
const personalPath = "/projects/" + projects.personal.id
let browser
const pages = []

async function request(method, path, status, token, body) {
    const response = await fetch(apiOrigin + "/api" + path, {
        method, headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    assert.equal(response.status, status, method + " " + path)
    return response.status === 204 ? undefined : response.json()
}

async function signIn(actor) {
    const page = await openPage(browser)
    pages.push(page)
    await page.navigate("/login")
    await login(page, actor.email, projectPassword)
    await page.text("All Projects")
    return page
}

async function absent(page, label) {
    assert.equal(await page.evaluate("document.body.innerText.includes(" + JSON.stringify(label) + ")"), false)
}

async function headerRole(page, role) {
    await page.wait("document.querySelector('main header')?.innerText.includes(" + JSON.stringify(role) + ")", "project header role " + role)
}

try {
    const { webSocketDebuggerUrl } = await (await fetch(devtools + "/json/version")).json()
    browser = await connection(webSocketDebuggerUrl)
    const owner = await signIn(actors.owner)
    const ownerToken = await owner.session()
    await owner.text(projects.team.name)
    await owner.text("Owner")
    await owner.click("Shared with Me")
    await owner.text("No projects shared with you")
    await owner.click("My Projects")
    await owner.text(projects.team.name)

    const { todo: first } = await request("POST", teamPath + "/todos", 201, ownerToken, { title: "First team task" })
    await request("POST", teamPath + "/todos", 201, ownerToken, { title: "Second team task" })
    const { sprint } = await request("POST", teamPath + "/sprints", 201, ownerToken, { name: "Team iteration" })
    await request("POST", "/sprints/" + sprint.id + "/start", 200, ownerToken, {})
    const { summary } = await request("POST", "/sprints/" + sprint.id + "/ai/summary", 200, ownerToken, {})
    assert.equal(summary.source, "mock")

    const admin = await signIn(actors.admin)
    const adminToken = await admin.session()
    const { projects: listed } = await request("GET", "/projects", 200, adminToken)
    assert.ok(listed.some(({ id, role, key }) => id === projects.team.id && role === "admin" && key === "SAME"))
    assert.ok(listed.some(({ id, role, key }) => id === projects.personal.id && role === "owner" && key === "SAME"))
    await request("POST", personalPath + "/todos", 201, adminToken, { title: "Private roadmap task" })
    await admin.click("My Projects")
    await admin.text(projects.personal.name)
    await absent(admin, projects.team.name)
    await admin.click("Shared with Me")
    await admin.text(projects.team.name)
    await absent(admin, projects.personal.name)
    await admin.click("All Projects")
    await admin.text(projects.personal.name)
    await admin.screenshot(process.env.M42_PROJECTS_SCREENSHOT)

    await admin.clickAria("Actions for " + projects.team.name)
    await admin.click("Edit")
    await admin.text("Edit project")
    assert.equal(await admin.evaluate("!!document.getElementById('project-key')"), false)
    await admin.fill("project-name", "Updated team roadmap")
    await admin.click("Save changes")
    await admin.text("Updated team roadmap")
    const stored = await request("GET", teamPath, 200, adminToken)
    assert.equal(stored.project.name, "Updated team roadmap")
    assert.equal(stored.project.key, "SAME")
    await admin.click("Updated team roadmap")
    await admin.text("First team task")
    await headerRole(admin, "Admin")
    await admin.text("Create sprint")
    await admin.text("Ask AI")
    await admin.clickAria("Switch project")
    await admin.text(projects.personal.name)
    await admin.evaluate("[...document.querySelectorAll('[role=menuitem]')].find(item => item.innerText.includes('Personal roadmap')).click()")
    await admin.text("Private roadmap task")
    await headerRole(admin, "Owner")
    await absent(admin, "First team task")
    await admin.fault("/api" + teamPath + "/todos", "hold", "Response", "GET")
    await admin.clickAria("Switch project")
    await admin.text("Updated team roadmap")
    await admin.evaluate("[...document.querySelectorAll('[role=menuitem]')].find(item => item.innerText.includes('Updated team roadmap')).click()")
    await admin.waitForHeldRequest()
    await absent(admin, "Private roadmap task")
    await admin.clickAria("Switch project")
    await admin.text(projects.personal.name)
    await admin.evaluate("[...document.querySelectorAll('[role=menuitem]')].find(item => item.innerText.includes('Personal roadmap')).click()")
    await admin.stopIntercepting()
    await admin.text("Private roadmap task")
    await absent(admin, "First team task")
    await admin.navigate(teamPath + "/backlog")
    await admin.text("First team task")

    const member = await signIn(actors.member)
    await member.text("Updated team roadmap")
    assert.equal(await member.evaluate("!!document.querySelector('[aria-label=\"Actions for Updated team roadmap\"]')"), false)
    await member.click("Updated team roadmap")
    await member.text("First team task")
    await headerRole(member, "Member")
    await absent(member, "Create sprint")
    await member.text("Ask AI")
    await member.text("Generate todos with AI")
    await absent(member, "Plan sprint with AI")
    await member.click("First team task")
    await member.wait("!!document.querySelector('[role=dialog] #todo-title')", "member todo edit")
    await member.text("Improve with AI")
    await absent(member, "Delete")
    await member.fill("todo-title", "Edited team task")
    await member.click("Save")
    await member.text("Edited team task")

    await member.evaluate("document.activeElement?.blur()")
    await member.key("?", 191)
    await member.text("Keyboard shortcuts")
    await member.press("Escape")
    await member.wait("!document.querySelector('[role=dialog][data-open]')", "shortcuts dialog closes")

    await member.click("Edited team task")
    const chatPath = "/api" + teamPath + "/ai/chat"
    await member.fault(chatPath, "rate-limit")
    await member.click("Improve with AI")
    await member.text("Kanbot Assistant")
    await member.text("Improve this todo.")
    await member.text("Too many requests")
    await member.stopIntercepting()
    await member.click("Try again")
    const reply = "Boolean(document.querySelector('[aria-label=Conversation] .wrap-break-word p'))"
    await member.wait(reply, "formatted assistant reply after retry")
    assert.equal(member.count(chatPath), 2)
    await member.reload()
    await member.click("Ask AI")
    await member.text("Improve this todo.")
    await member.wait(reply, "restored assistant reply after reload")
    assert.equal(member.count(chatPath), 2)
    await member.press("Escape")
    await member.wait("!document.querySelector('[role=dialog][data-open]')", "assistant closes")

    await absent(member, "Add multiple todos")
    await member.evaluate("document.getElementById('quick-create-input').focus()")
    await member.insertText("Batch two")
    await member.evaluate("document.getElementById('quick-create-input').form.requestSubmit()")
    await member.text("Batch two")
    await member.evaluate("document.querySelector('[aria-label=\"Reorder " + first.key + "\"]').focus()")
    await member.press(" ")
    await member.wait("document.activeElement?.getAttribute('aria-pressed') === 'true'", "keyboard drag starts")
    await until(async () => {
        await member.press("ArrowDown")
        return member.evaluate("[...document.querySelectorAll('[role=status]')].some(item => /is now at position [2-9]/.test(item.textContent))")
    }, "keyboard drag moves over another todo")
    await member.press(" ")
    await until(async () => (await request("GET", teamPath + "/todos?sprintId=backlog", 200, await member.session())).todos[0]?.id !== first.id,
        "member drag reorder committed")

    const activeBoardPath = "/api/sprints/" + sprint.id + "/todos"
    await member.navigate(teamPath + "/sprints/missing")
    await member.text("Sprint not found")
    assert.equal(member.count(activeBoardPath, "GET"), 0)
    await member.click("Ask AI")
    await member.wait(`[...document.querySelectorAll('button')].some(button =>
        button.textContent.trim() === 'Daily stand-up' && !button.disabled)`, "stand-up has the active board")
    assert.equal(member.count(activeBoardPath, "GET"), 1)
    await member.click("Daily stand-up")
    await member.text("Sprint: Team iteration")
    await until(async () => (await member.response(chatPath).catch(() => undefined))?.source === "mock", "stand-up response")

    await member.navigate(teamPath + "/sprints/" + sprint.id)
    await member.text("Mock AI")
    await absent(member, "Regenerate")
    await member.width(390)
    if (!await member.evaluate("document.documentElement.classList.contains('dark')")) await member.clickAria("Switch to dark mode")
    assert.equal(await member.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await member.clickAria("Open menu")
    await member.wait("Boolean(document.querySelector('[role=dialog][data-open] nav'))", "mobile navigation opens")
    await member.press("Escape")
    await member.wait("!document.querySelector('[role=dialog][data-open]')", "mobile navigation closes")
    await member.screenshot(process.env.M42_MEMBER_SCREENSHOT)

    const outsider = await signIn(actors.outsider)
    await outsider.navigate(teamPath + "/backlog")
    await outsider.wait("location.pathname === '/projects'", "redirect after confirmed inaccessible project")
    await outsider.text("No projects yet")
    await absent(outsider, "Edited team task")

    await admin.click("Create sprint")
    await admin.wait("!!document.querySelector('[role=dialog]')", "admin sprint dialog")
    await request("PATCH", teamPath + "/members/" + actors.admin.id, 200, ownerToken, { role: "member" })
    await admin.evaluate("window.dispatchEvent(new Event('visibilitychange'))")
    await headerRole(admin, "Member")
    await absent(admin, "Create sprint")
    assert.equal(await admin.evaluate("!!document.querySelector('[role=dialog]')"), false)
    await request("DELETE", teamPath + "/members/" + actors.admin.id, 204, ownerToken)
    await admin.evaluate("window.dispatchEvent(new Event('visibilitychange'))")
    await admin.wait("location.pathname === '/projects'", "redirect after membership removal")
    await admin.text(projects.personal.name)
    await absent(admin, "Updated team roadmap")
    await admin.clickAria("Account menu")
    await admin.confirmLogout()
    await admin.text("Welcome back")
    await login(admin, legacy.email, legacy.password)
    await admin.text("Fixture project")
    await admin.text("Verify email")
    await absent(admin, projects.personal.name)

    await owner.navigate("/projects")
    await owner.click("New project")
    await owner.fill("project-name", "New owned project")
    await owner.click("Create project")
    await headerRole(owner, "Owner")
    const createdId = await owner.evaluate("location.pathname.split('/')[2]")
    await request("DELETE", "/projects/" + createdId, 204, ownerToken)
    await owner.evaluate("window.dispatchEvent(new Event('visibilitychange'))")
    await owner.wait("location.pathname === '/projects'", "redirect after project deletion")
    await absent(owner, "New owned project")
    console.log("Projects browser integration passed: roles, mutations, keyboard reorder, shortcuts, external AI prompt, retry, chat persistence, saved summary, project and account switching, and mobile.")
} finally {
    await Promise.allSettled(pages.map((page) => page.close()))
    browser?.close()
    await fixture.stop()
}
