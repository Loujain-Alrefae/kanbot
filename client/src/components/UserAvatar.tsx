import { avatarColorIndex, initialsForName } from "@/lib/avatar"
import { cn } from "@/lib/utils"

const colors = [
    "bg-indigo-100 text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200",
    "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200",
    "bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200",
    "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-200",
    "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
    "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200",
] as const

const sizes = { sm: "size-9 text-xs", md: "size-10 text-sm", lg: "size-16 text-xl" }

export function UserAvatar({ userId, name, size = "md", className }: {
    userId: string
    name: string
    size?: keyof typeof sizes
    className?: string
}) {
    return <span aria-hidden="true" className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-semibold",
        sizes[size], colors[avatarColorIndex(userId, colors.length)], className,
    )}>{initialsForName(name)}</span>
}
