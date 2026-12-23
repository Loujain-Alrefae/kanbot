import assert from "node:assert/strict"
import { legacy, startAuthFixture } from "./auth-fixture.mjs"
import { connection, devtools, login, openPage, until } from "./browser-fixture.mjs"

const projectMembers = "/projects/synthetic-m41-project/members"
const resendPath = "/api/auth/email-verification/resend"
const fixture = await startAuthFixture()
let browser
let page

try {
    const { webSocketDebuggerUrl } = await (await fetch(devtools + "/json/version")).json()
    browser = await connection(webSocketDebuggerUrl)
    page = await openPage(browser)
    await page.navigate("/login?redirect=" + encodeURIComponent(projectMembers))
    await login(page, legacy.email, legacy.password)
    await page.wait("location.pathname === " + JSON.stringify(projectMembers), "legacy members page")
    await page.text("Verify your email to manage members and invitations.")
    assert.equal(await page.evaluate("document.body.innerText.includes('Invite Member')"), false)
    await page.evaluate("[...document.querySelectorAll('a')].find(a => a.href.includes('redirect=') && a.textContent.trim() === 'Verify Email').click()")
    await page.wait("location.pathname === '/verify-email'", "verification page")
    await page.text(legacy.email)

    const inboxCount = fixture.inbox.messages.length
    await page.click("Send verification code")
    const result = await until(() => page.statuses(resendPath, "POST").find(({ status, error }) => status || error),
        "OTP resend POST response")
    assert.equal(result.status, 202, "OTP resend POST outcome " + JSON.stringify(result))
    assert.equal(page.count(resendPath, "POST"), 1)

    const code = await until(() => fixture.inbox.messages.slice(inboxCount).find((mail) =>
        mail.recipient.email === legacy.email && mail.subject === "Verify your Kanbot email address")
        ?.text.match(/Verification code: ([0-9]{6})/)?.[1], "new OTP in the legacy account mock inbox")
    await page.fill("email-code", code)
    await page.click("Verify email")
    await page.text("Email verified")
    await page.click("Continue")
    await page.text("Invite Member")
    assert.equal(await page.evaluate("location.pathname"), projectMembers)
    console.log("Legacy OTP Chrome integration passed: resend, mock delivery, confirmation and return to Members.")
} finally {
    try { await page?.close() }
    finally {
        browser?.close()
        await fixture.stop()
    }
}
