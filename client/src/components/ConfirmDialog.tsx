import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"

interface ConfirmDialogProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    title: string
    description: string
    confirmLabel?: string
    loading?: boolean
    loadingLabel?: string
    confirmVariant?: "destructive" | "default"
    error?: string
    onConfirm: () => void
}

export function ConfirmDialog({
    open,
    onOpenChange,
    title,
    description,
    confirmLabel = "Delete",
    loading = false,
    loadingLabel = "Deleting\u2026",
    confirmVariant = "destructive",
    error,
    onConfirm,
    }: ConfirmDialogProps) {
    return (
        <Dialog open={open} onOpenChange={(next) => !loading && onOpenChange(next)}>
        <DialogContent>
            <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
            </DialogHeader>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
                Cancel
            </Button>
            <Button variant={confirmVariant} onClick={onConfirm} disabled={loading}>
                {loading ? loadingLabel : confirmLabel}
            </Button>
            </DialogFooter>
        </DialogContent>
        </Dialog>
    )
}