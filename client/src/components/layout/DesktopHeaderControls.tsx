import { useContext } from "react"
import { ThemeToggle } from "@/components/ThemeToggle"
import { HeaderNotificationSlot } from "./header-notification-slot"

export function DesktopHeaderControls() {
    const notificationSlot = useContext(HeaderNotificationSlot)

    return (
        <div className="hidden items-center gap-3 lg:flex">
            <div ref={notificationSlot} className="contents" />
            <ThemeToggle variant="outline" className="size-10" />
        </div>
    )
}
