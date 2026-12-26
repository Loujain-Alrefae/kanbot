import { createContext } from "react"

export const HeaderNotificationSlot = createContext<((element: HTMLDivElement | null) => void) | undefined>(undefined)
