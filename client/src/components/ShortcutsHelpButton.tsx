import { CircleHelp } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useShortcutsStore } from "@/store/shortcuts.store"

export function ShortcutsHelpButton() {
    const setOpen = useShortcutsStore((s) => s.setOpen)

    return (
        <Button
        variant="ghost"
        size="icon"
        className="size-9"
        onClick={() => setOpen(true)}
        aria-label="Keyboard shortcuts"
        aria-keyshortcuts="?"
        title="Keyboard shortcuts (?)"
        >
        <CircleHelp className="size-5" aria-hidden="true" />
        </Button>
    )
}