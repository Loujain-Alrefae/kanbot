import { setTimeout as delay } from "node:timers/promises"
import assert from "node:assert/strict"
import { apiOrigin, startAuthFixture } from "./auth-fixture.mjs"
import { connection, devtools, login, openPage, until } from "./browser-fixture.mjs"
import { actors, extra, projectPassword, projects } from "./project-fixture.mjs"

const fixture = await startAuthFixture({ teamDemo: true })
const teamPath = "/projects/" + projects.team.id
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

async function signIn(actor, password = projectPassword) {
    const page = await openPage(browser)
    pages.push(page)
    await page.navigate("/login")
    await login(page, actor.email, password)
    return page
}

async function absent(page, label) {
    assert.equal(await page.evaluate("document.body.innerText.includes(" + JSON.stringify(label) + ")"), false)
}

async function invite(page, email, role) {
    await page.click("Invite Member")
    await page.fill("invite-email", email)
    if (role) {
        await page.clickAria("Role")
        await page.wait("Boolean(document.querySelector('[data-slot=select-content][data-open] [role=option]'))", "role options")
        await page.evaluate("[...document.querySelectorAll('[role=option]')].find(option => option.textContent.trim().toLowerCase() === " +
            JSON.stringify(role) + ").click()")
    }
    await page.click("Send Invitation", true)
}

try {
    const { webSocketDebuggerUrl } = await (await fetch(devtools + "/json/version")).json()
    browser = await connection(webSocketDebuggerUrl)
    const owner = await signIn(actors.owner)
    const ownerToken = await owner.session()
    await owner.click(projects.team.name)
    await owner.click("Members")
    await owner.text("4 team members")
    await owner.text("You")
    await owner.evaluate("(() => { const field = document.querySelector('[aria-label=\"Search members\"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'collab'); field.dispatchEvent(new Event('input',{bubbles:true})); })()")
    await owner.text("Collaborator")
    assert.equal(await owner.evaluate("document.querySelectorAll('main ul li').length"), 1)
    await owner.evaluate("(() => { const field = document.querySelector('[aria-label=\"Search members\"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ''); field.dispatchEvent(new Event('input',{bubbles:true})); })()")
    await owner.screenshot(process.env.M43_TEAM_SCREENSHOT)

    const email = "browser-admin@example.test"
    await invite(owner, email, "admin")
    await owner.text(email)
    await owner.text("Invitation created successfully.")
    assert.equal(owner.count("/api" + teamPath + "/invitations"), 1)
    const delivery = await until(() => fixture.inbox.messages.find((mail) => mail.recipient.email === email), "mock invitation")
    assert.equal(delivery.text.includes(projects.team.name) && delivery.text.includes("as a admin"), true)
    await owner.text("4 team members")
    await owner.screenshot(process.env.M43_INVITATIONS_SCREENSHOT)
    await invite(owner, email)
    await owner.text("An invitation cannot be created for this address.")
    await owner.click("Cancel")
    await owner.clickAria("Revoke invitation for " + email)
    await owner.click("Revoke Invitation")
    await owner.text("Invitation revoked.")
    await absent(owner, email)
    await owner.evaluate("[...document.querySelectorAll('[aria-label=\"Team sections\"] button')].find(button => button.textContent.trim() === 'Members').click()")
    await owner.clickAria("Actions for Collaborator")
    await owner.click("Change Role")
    await owner.text("from member to admin")
    await owner.wait('[...document.querySelectorAll("[role=dialog] button")].some(button => button.textContent.trim() === "Change role" && button.classList.contains("bg-primary"))', "default role confirmation")
    await owner.click("Change role")
    await owner.text("Member role updated.")
    await owner.clickAria("Actions for Collaborator")
    await owner.click("Remove Member")
    await owner.text("will lose access")
    await owner.wait('[...document.querySelectorAll("[role=dialog] button")].some(button => button.textContent.trim() === "Remove Member" && button.classList.contains("bg-destructive/10"))', "destructive removal confirmation")
    await owner.evaluate("[...document.querySelectorAll('[role=dialog] button')].find(button => button.textContent.trim() === 'Remove Member').click()")
    await owner.text("3 team members")
    await absent(owner, "Collaborator")


    const { sprints: [activeSprint] } = await request("GET", teamPath + "/sprints", 200, ownerToken)
    const { todo: moveTask } = await request("POST", teamPath + "/todos", 201, ownerToken, {
        title: "Verify board movement", sprintId: activeSprint.id, status: "todo",
    })
    await owner.width(1440)
    await owner.navigate(teamPath + "/board")
    await owner.text(moveTask.title)
    if (await owner.evaluate("document.documentElement.classList.contains('dark')")) await owner.clickAria("Switch to light mode")
    const movePath = "/api/todos/" + moveTask.id + "/move"
    const inColumn = (status) => owner.wait(
        "document.querySelector('#column-" + status + "-heading')?.closest('section').textContent.includes(" + JSON.stringify(moveTask.title) + ")",
        "task in " + status,
    )
    async function menuMove(label) {
        await owner.clickAria("Actions for " + moveTask.key)
        await owner.click("Move to " + label)
    }

    const point = (expression) => owner.evaluate("(() => { const r = (" + expression + ").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })()")
    async function dragTo(status, { cancel = false, staysIn } = {}) {
        await owner.wait('!document.querySelector("[role=menu]")', "card menu closed")
        const [x, y] = await point("[...document.querySelectorAll('li button')].find(button => button.textContent.trim() === 'Verify board movement')")
        const [tx, ty] = await point("document.querySelector('#column-" + status + "-heading').closest('section')")
        await owner.pointer("mouseMoved", x, y, false)
        await owner.pointer("mousePressed", x, y, true)
        await owner.pointer("mouseMoved", x + 10, y, true)
        await owner.wait('Boolean(document.querySelector(".cursor-grabbing"))', "drag overlay active")
        await owner.pointer("mouseMoved", tx, ty, true)
        await delay(100)
        if (staysIn) await inColumn(staysIn)
        if (status === "in_progress") await inColumn(status)
        if (cancel) await owner.key("Escape", 27)
        await owner.pointer("mouseReleased", tx, ty, false)
        await owner.wait('!document.querySelector(".cursor-grabbing")', "drag overlay closes")
        await delay(100)
    }
    await dragTo("in_progress", { cancel: true })
    await inColumn("todo")
    assert.equal(owner.count(movePath), 0)
    await dragTo("done", { staysIn: "todo" })
    await owner.text(moveTask.key + " can only move to In Progress.")
    await inColumn("todo")
    assert.equal(owner.count(movePath), 0)
    await menuMove("Done")
    await owner.text(moveTask.key + " can only move to In Progress.")
    await inColumn("todo")
    assert.equal(owner.count(movePath), 0)
    await dragTo("in_progress")
    await inColumn("in_progress")
    await menuMove("To Do")
    await inColumn("todo")
    await menuMove("In Progress")
    await inColumn("in_progress")
    await menuMove("In Review")
    await inColumn("in_review")
    await menuMove("Done")
    await inColumn("done")
    await menuMove("To Do")
    await owner.text(moveTask.key + " can only move to In Review.")
    await inColumn("done")
    assert.equal(owner.count(movePath), 5)
    await menuMove("In Review")
    await inColumn("in_review")
    await menuMove("In Progress")
    await inColumn("in_progress")

    const helpOpen = 'Boolean(document.querySelector("[role=dialog]")?.textContent.includes("Keyboard shortcuts"))'
    await owner.key("?", 191)
    await owner.wait(helpOpen, "shortcut help opens")
    await owner.key("?", 191)
    await owner.wait("!(" + helpOpen + ")", "shortcut help closes")
    await owner.click(moveTask.title)
    await owner.wait('Boolean(document.querySelector("[role=dialog]"))', "task dialog opens")
    assert.equal(await owner.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', cancelable: true }))"), true)
    assert.equal(await owner.evaluate(helpOpen), false)
    await owner.key("Escape", 27)
    await owner.navigate(teamPath + "/backlog")
    await owner.wait('Boolean(document.querySelector("[data-hotkey=search]"))', "backlog search")
    await owner.key("/", 191)
    assert.equal(await owner.evaluate('document.activeElement.matches("[data-hotkey=search]")'), true)
    assert.equal(await owner.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }))"), true)
    assert.equal(await owner.evaluate(helpOpen), false)
    await owner.navigate(teamPath + "/board")
    await inColumn("in_progress")
    await owner.clickAria("Switch to dark mode")
    await owner.wait("document.documentElement.classList.contains('dark')", "desktop dark theme")
    await owner.width(320)
    assert.equal(await owner.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await owner.clickAria("Switch to light mode")
    await owner.wait("!document.documentElement.classList.contains('dark')", "mobile light theme")
    assert.equal(await owner.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await owner.clickAria("Keyboard shortcuts")
    await owner.wait(helpOpen, "shortcut help on mobile")
    console.log("Kanban, shortcuts, themes, and member confirmations passed.")

    const admin = await signIn(actors.admin)
    await admin.navigate(teamPath + "/members")
    await admin.text("3 team members")
    await admin.click("Pending Invitations")
    await admin.text("admin-pending@example.test")
    await absent(admin, "owner-pending@example.test")
    await admin.click("Invite Member")
    await admin.clickAria("Role")
    await admin.wait("Boolean(document.querySelector('[data-slot=select-content][data-open] [role=option]'))", "member-only role options")
    assert.equal(await admin.evaluate("document.querySelectorAll('[data-slot=select-content][data-open] [role=option]').length"), 1)
    await admin.key("Escape", 27)
    await admin.wait("!document.querySelector('[data-slot=select-content][data-open]')", "role popup closes")
    await admin.fill("invite-email", "browser-member@example.test")
    await admin.click("Send Invitation")
    await admin.text("browser-member@example.test")
    await admin.click("Invite Member")
    await admin.text("Send Invitation")
    await request("PATCH", teamPath + "/members/" + actors.admin.id, 200, ownerToken, { role: "member" })
    await admin.evaluate("window.dispatchEvent(new Event('visibilitychange'))")
    await admin.wait("!document.querySelector('[role=dialog]') && !document.body.innerText.includes('Pending Invitations')", "downgrade closes invite and clears view")
    await absent(admin, "admin-pending@example.test")
    await request("DELETE", teamPath + "/members/" + actors.admin.id, 204, ownerToken)
    await admin.evaluate("window.dispatchEvent(new Event('visibilitychange'))")
    await admin.wait("location.pathname === '/projects'", "removal returns to projects")
    await admin.text(projects.personal.name)

    const member = await signIn(actors.member)
    await member.navigate(teamPath + "/members")
    await member.text("2 team members")
    await absent(member, "Invite Member")
    await absent(member, "Pending Invitations")
    assert.equal(member.count("/api" + teamPath + "/invitations", "GET"), 0)
    await member.click("Backlog")
    await member.text("Review acceptance criteria")
    await member.click("Ask AI")
    await member.text("Kanbot Assistant")
    await absent(member, "Plan sprint")
    await absent(member, "Summarize sprint")
    await member.fill("chat-input", "Give a project update")
    await member.click("Send")
    const chat = await until(() => member.response("/api" + teamPath + "/ai/chat").catch(() => undefined), "member chat")
    assert.equal(chat.source, "mock")
    assert.ok(chat.message.content)
    await member.press("Escape")
    await member.wait("!document.body.innerText.includes('Kanbot Assistant')", "assistant closes")
    await member.click("Generate todos with AI")
    await member.fill("ai-feature", "Improve project documentation")
    await member.click("Generate")
    await member.click("Add 5 selected to backlog")
    await member.text("5 todos added to the backlog")
    await request("POST", teamPath + "/ai/plan-sprint", 403, await member.session(), { capacity: 5 })
    const { sprints: [sprint] } = await request("GET", teamPath + "/sprints", 200, await member.session())
    await request("POST", "/sprints/" + sprint.id + "/ai/summary", 403, await member.session())
    await member.navigate(teamPath + "/sprints/" + sprint.id)
    await member.text("Mock AI")
    await absent(member, "Regenerate")
    await member.width(320)
    if (await member.evaluate("document.documentElement.classList.contains('dark')")) await member.clickAria("Switch to light mode")
    await member.clickAria("Switch to dark mode")
    await member.navigate(teamPath + "/members")
    await member.text("2 team members")
    assert.equal(await member.evaluate("document.documentElement.scrollWidth <= innerWidth"), true)
    await member.screenshot(process.env.M43_MOBILE_SCREENSHOT)
    await member.width(1440)
    await member.clickAria("Account menu")
    await member.confirmLogout()
    await member.text("Welcome back")
    console.log("Team and AI browser integration passed with the real local server, Mock Email and Mock AI.")
} finally {
    await Promise.allSettled(pages.map((page) => page.close()))
    browser?.close()
    await fixture.stop()
}

// The verification limiter is per IP. Run legacy OTP after shutting down the team fixture.
await import("./legacy-otp-browser.mjs")
