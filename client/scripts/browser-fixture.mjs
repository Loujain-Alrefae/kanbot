import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { writeFile } from "node:fs/promises"
import { browserOrigin, apiOrigin } from "./auth-fixture.mjs"

export const devtools = "http://127.0.0.1:" + Number(process.env.KANBOT_TEST_CDP_PORT ?? 9228)
const quoted = JSON.stringify

export async function until(check, label) {
    for (let attempt = 0; attempt < 120; attempt++) {
        const result = await check()
        if (result) return result
        await delay(100)
    }
    throw new Error("Timed out waiting for " + label)
}

export async function connection(url) {
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
        socket.addEventListener("open", resolve, { once: true })
        socket.addEventListener("error", reject, { once: true })
    })
    let id = 0
    const calls = new Map()
    const handlers = new Map()
    socket.addEventListener("message", ({ data }) => {
        const wire = JSON.parse(data)
        if (wire.id) {
            const handler = calls.get(wire.id)
            calls.delete(wire.id)
            if (wire.error) handler?.reject(new Error(handler.method + " failed"))
            else handler?.resolve(wire.result)
        } else {
            handlers.get(wire.method)?.(wire.params)
        }
    })
    return {
        send(method, params = {}) {
            return new Promise((resolve, reject) => {
                const seq = ++id
                calls.set(seq, { resolve, reject, method })
                socket.send(JSON.stringify({ id: seq, method, params }))
                setTimeout(() => {
                    if (calls.delete(seq)) reject(new Error(method + " timed out"))
                }, 12_000).unref()
            })
        },
        on(method, callback) { handlers.set(method, callback) },
        close() { socket.close() },
    }
}

export async function openPage(browser, sharedContext) {
    const browserContextId = sharedContext ?? (await browser.send("Target.createBrowserContext")).browserContextId
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId })
    const targets = await (await fetch(devtools + "/json/list")).json()
    const target = targets.find((entry) => entry.id === targetId)
    assert.ok(target)
    const page = await connection(target.webSocketDebuggerUrl)
    const events = []
    const responses = []
    const failures = []
    const consoleMessages = []
    let failure
    let heldRequest
    let heldNetworkId
    let interceptionError
    let intercepting = false
    page.on("Network.requestWillBeSent", ({ request, requestId }) => {
        const path = new URL(request.url).pathname
        if (path.startsWith("/api/")) events.push({ path, url: request.url, method: request.method, requestId })
    })
    page.on("Network.responseReceived", ({ requestId, response }) => { responses.push({ requestId, status: response.status }) })
    page.on("Network.loadingFailed", ({ requestId, errorText, canceled }) => { failures.push({ requestId, errorText, canceled }) })
    page.on("Runtime.consoleAPICalled", ({ args }) => {
        consoleMessages.push(args.map(({ value, description }) => String(value ?? description ?? "")).join(" "))
    })
    page.on("Fetch.requestPaused", (event) => {
        void (async () => {
            const path = new URL(event.request.url).pathname
            const targeted = failure && failure.path === path && event.request.method === failure.method
            if (targeted) {
                const mode = failure.mode
                failure = undefined
                if (mode === "hold") {
                    heldRequest = event.requestId
                    heldNetworkId = event.networkId ?? events.findLast((entry) => entry.path === path && entry.method === event.request.method)?.requestId
                } else if (mode === "rate-limit" || mode === "missing") {
                    await page.send("Fetch.fulfillRequest", {
                        requestId: event.requestId, responseCode: mode === "missing" ? 404 : 429,
                        responseHeaders: [
                            { name: "Content-Type", value: "application/json" },
                            { name: "Access-Control-Allow-Origin", value: browserOrigin },
                            { name: "Access-Control-Expose-Headers", value: "Retry-After" },
                            { name: "Retry-After", value: "90" },
                        ],
                        body: Buffer.from(JSON.stringify({ error: { code: mode === "missing" ? "NOT_FOUND" : "RATE_LIMITED", message: "Unavailable." } })).toString("base64"),
                    })
                } else await page.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Failed" })
            } else await page.send(event.responseStatusCode ? "Fetch.continueResponse" : "Fetch.continueRequest", { requestId: event.requestId })
        })().catch((error) => {
            if (intercepting && !heldRequest && error.message !== "Fetch.continueResponse failed") interceptionError = error
        })
    })
    await Promise.all(["Page.enable", "Network.enable", "Runtime.enable"].map((method) => page.send(method)))
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

    async function evaluate(expression) {
        if (interceptionError) throw interceptionError
        const result = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
        if (result.exceptionDetails) throw new Error("The browser could not perform the test action")
        return result.result.value
    }
    const wait = (expression, label) => until(() => evaluate(expression).catch(() => false), label)
    const text = (value) => wait("document.body.innerText.includes(" + quoted(value) + ")", "UI text " + value)
    const xpath = (label) => "[...document.querySelectorAll('button,a,[role=menuitem]')].find((item) => item.textContent.trim() === " + quoted(label) + ")"

    return {
        statuses: (path, method) => events.filter((event) => event.path === path && (!method || event.method === method)).map(({ requestId }) => ({
            status: responses.findLast((response) => response.requestId === requestId)?.status,
            error: failures.findLast((failure) => failure.requestId === requestId)?.errorText,
        })),
        count: (path, method = "POST") => events.filter((event) => event.path === path && event.method === method).length,
        async response(path) {
            const event = events.findLast((entry) => entry.path === path && entry.method === "POST")
            assert.ok(event)
            const { body, base64Encoded } = await page.send("Network.getResponseBody", { requestId: event.requestId })
            return JSON.parse(base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body)
        },
        evaluate,
        wait,
        text,
        navigate: (path) => page.send("Page.navigate", { url: path.startsWith("/") ? browserOrigin + path : path }),
        reload: () => page.send("Page.reload"),
        focus: () => page.send("Page.bringToFront"),
        fill: async (id, value) => {
            await wait("!!document.getElementById(" + quoted(id) + ")", "input " + id)
            await evaluate("(() => { const input = document.getElementById(" + quoted(id) + "); " +
                "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, " + quoted(value) + ");" +
                "input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true})); })()")
        },
        click: async (label, twice = false) => {
            const button = xpath(label)
            await wait("Boolean(" + button + ")", label)
            await evaluate("(() => { const el = " + button + "; el.click();" + (twice ? "el.click();" : "") + " })()")
        },
        async confirmLogout() {
            await this.click("Log out")
            const button = '[...document.querySelectorAll("[role=dialog] button")].find(button => button.textContent.trim() === "Log out")'
            await wait("Boolean(" + button + ")", "logout confirmation")
            await evaluate("(" + button + ").click()")
        },
        clickAria: async (label) => {
            const selector = quoted('[aria-label="' + label + '"]')
            await wait("!!document.querySelector(" + selector + ")", label)
            await evaluate("document.querySelector(" + selector + ").click()")
        },
        tab: async () => {
            await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
            await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
        },
        insertText: (text) => page.send("Input.insertText", { text }),
        press: (key) => page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key === " " ? "Space" : key,
            windowsVirtualKeyCode: { Backspace: 8, " ": 32, ArrowDown: 40, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowRight: 39 }[key] }),
        pointer: (type, x, y, down) => page.send("Input.dispatchMouseEvent", {
            type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: down ? 1 : 0,
        }),
        width: (width, mobile = false) => page.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile }),
        key: async (key, windowsVirtualKeyCode) => {
            for (const type of ["keyDown", "keyUp"]) {
                await page.send("Input.dispatchKeyEvent", {
                    type, key, code: key === " " ? "Space" : key, windowsVirtualKeyCode,
                    ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}),
                })
            }
        },
        screenshot: async (file, fullPage = false) => {
            if (!file) return
            await evaluate("document.fonts.ready.then(() => true)")
            const metrics = fullPage ? (await page.send("Page.getLayoutMetrics")).cssContentSize : null
            const { data } = await page.send("Page.captureScreenshot", { format: "png",
                ...(metrics && { captureBeyondViewport: true, clip: { ...metrics, width: await evaluate("innerWidth"), scale: 1 } }),
            })
            await writeFile(file, Buffer.from(data, "base64"))
        },
        fault: async (path, mode, stage = "Request", method = "POST") => {
            intercepting = true
            heldRequest = undefined
            failure = { path, mode, method }
            await page.send("Fetch.enable", { patterns: [{ urlPattern: apiOrigin + path + "*", requestStage: stage }] })
        },
        waitForHeldRequest: () => until(() => heldRequest, "held API response"),
        expectHeldResponseCanceled: () => until(() => heldNetworkId && failures.some((entry) =>
            entry.requestId === heldNetworkId && (entry.canceled || entry.errorText === "net::ERR_ABORTED")),
        "held request canceled by the application"),
        stopIntercepting: () => { intercepting = false; return page.send("Fetch.disable") },
        tokenIsAbsent: async (token) => {
            assert.equal(await evaluate("location.href.includes(" + quoted(token) + ")"), false)
            assert.equal(await evaluate("JSON.stringify({...localStorage,...sessionStorage}).includes(" + quoted(token) + ")"), false)
            assert.equal(await evaluate("Boolean(history.state && JSON.stringify(history.state).includes(" + quoted(token) + "))"), false)
            assert.equal(consoleMessages.some((message) => message.includes(token)), false)
            assert.equal(events.some(({ url }) => url.includes(token)), false)
        },
        openSibling: () => openPage(browser, browserContextId),
        session: () => evaluate("JSON.parse(localStorage.getItem('kanbot-auth'))?.state.token ?? null"),
        close: async () => {
            page.close()
            if (sharedContext) await browser.send("Target.closeTarget", { targetId })
            else await browser.send("Target.disposeBrowserContext", { browserContextId })
        },
    }
}

export async function login(page, email, password) {
    await page.fill("email", email)
    await page.fill("password", password)
    await page.click("Log in")
    await page.wait("location.pathname.startsWith('/projects') || location.pathname === '/verify-email' || location.pathname === '/profile' || location.pathname.startsWith('/invitations/')", "session redirect")
}
