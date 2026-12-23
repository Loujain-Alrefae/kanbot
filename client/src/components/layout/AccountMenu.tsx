import { useState } from "react"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import { ChevronsUpDown, CircleUserRound, LogOut } from "lucide-react"
import { Link } from "react-router"
import { UserAvatar } from "@/components/UserAvatar"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { useLogout } from "@/features/auth/hooks/useLogout"
import { cn } from "@/lib/utils"
import { useAuthStore } from "@/store/auth.store"

export function AccountMenu({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
    const user = useAuthStore((state) => state.user)
    const logout = useLogout()
    const [confirmLogout, setConfirmLogout] = useState(false)
    if (!user) return null

    return <>
    <DropdownMenu>
        <DropdownMenuTrigger
            aria-label="Account menu"
            className={cn("flex items-center rounded-lg border border-transparent text-start outline-none hover:bg-sidebar-accent/70 focus-visible:ring-2 focus-visible:ring-ring",
                collapsed ? "mx-auto size-11 justify-center" : "w-full gap-2 p-1.5")}
        >
            <UserAvatar userId={user.id} name={user.name} size="sm" />
            {!collapsed && <><span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-sm font-medium" title={user.name} dir="auto">{user.name}</span>
                <span className="block truncate text-xs text-muted-foreground" title={user.email}>{user.email}</span>
            </span><ChevronsUpDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /></>}
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" className="w-56">
            <div className="px-2 py-2">
                <p className="truncate text-sm font-semibold" dir="auto">{user.name}</p>
                <p className="truncate text-xs text-muted-foreground">{user.email}</p>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem render={<Link to="/profile" onClick={onNavigate} />} nativeButton={false}>
                <CircleUserRound aria-hidden="true" /> My Profile
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setConfirmLogout(true)}>
                <LogOut aria-hidden="true" /> Log out
            </DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
    <ConfirmDialog
        open={confirmLogout}
        onOpenChange={setConfirmLogout}
        title="Log out of Kanbot?"
        description="You will need to log in again to see your projects."
        confirmLabel="Log out"
        confirmVariant="default"
        onConfirm={() => {
            setConfirmLogout(false)
            onNavigate?.()
            logout()
        }}
    />
    </>
}
