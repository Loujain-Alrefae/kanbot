import { lazy, Suspense, useEffect, useState } from "react"
import { QUICK_CREATE_INPUT_ID } from "@/features/backlog/constants"
import { useHotkeys } from "@/hooks/useHotkeys"
import { useShortcutsStore } from "@/store/shortcuts.store"


const ShortcutsDialog = lazy(() => import("./ShortcutsDialog").then((module) => ({ default: module.ShortcutsDialog })))

function focus(element: HTMLElement | null): boolean {
    if (!element) return false // not on a page that has it: let the key do its normal thing
    element.focus()
    return true
}

function isTyping(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
}

/* Mounted once in the app shell. Each shortcut looks for its target in the page, so it only acts where it makes sense. */
export function Hotkeys() {
    const helpOpen = useShortcutsStore((s) => s.open)
    const setHelpOpen = useShortcutsStore((s) => s.setOpen)

    const [helpOpened, setHelpOpened] = useState(false)
    if (helpOpen && !helpOpened) setHelpOpened(true)

    useHotkeys({
        c: () => focus(document.getElementById(QUICK_CREATE_INPUT_ID)),
        "/": () => focus(document.querySelector<HTMLElement>('[data-hotkey="search"]')),
    })

    // "?" is handled here, not in useHotkeys, so it works with Shift and on any keyboard layout:
    // on most layouts it is Shift + "/", and `code` is the physical key, so it also works on the Arabic layout.
    useEffect(() => {
        function onKeyDown(event: KeyboardEvent) {
        const isHelpKey = event.key === "?" || (event.code === "Slash" && event.shiftKey)
        if (!isHelpKey || event.defaultPrevented || event.repeat || event.isComposing) return
        if (event.ctrlKey || event.altKey || event.metaKey) return // never fight browser shortcuts
        if (isTyping(event.target)) return

        const { open, toggle } = useShortcutsStore.getState()
        // Ignore the key while another dialog or the AI drawer is open. If this list is the open one, "?" closes it.
        if (!open && document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]')) return

        event.preventDefault()
        toggle()
        }

        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [])

    return helpOpened && (
        <Suspense fallback={<span role="status" className="sr-only">Loading keyboard shortcuts</span>}>
            <ShortcutsDialog open={helpOpen} onOpenChange={setHelpOpen} />
        </Suspense>
    )
}