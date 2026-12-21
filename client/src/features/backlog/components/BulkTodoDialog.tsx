import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { useBulkCreateTodos } from "@/hooks/useTodos"

export function BulkTodoDialog({ projectId, onClose }: { projectId: string; onClose(): void }) {
    const [text, setText] = useState("")
    const bulk = useBulkCreateTodos(projectId)
    const titles = text.split("\n").map((title) => title.trim()).filter(Boolean)
    const invalid = titles.length > 50 || titles.some((title) => title.length > 200)
    return (
        <Dialog open onOpenChange={(open) => { if (!open && !bulk.isPending) onClose() }}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Add multiple todos</DialogTitle>
                    <DialogDescription>Enter one title per line to add up to 50 todos to the backlog.</DialogDescription>
                </DialogHeader>
                <form className="space-y-4" onSubmit={(event) => {
                    event.preventDefault()
                    if (!titles.length || invalid || bulk.isPending) return
                    bulk.mutate(titles.map((title) => ({ title })), { onSuccess: onClose })
                }}>
                    <label className="block space-y-2 text-sm font-medium">
                        <span>Todo titles</span>
                        <Textarea id="bulk-titles" rows={6} value={text} onChange={(event) => setText(event.target.value)} />
                    </label>
                    {invalid && <p role="alert" className="text-sm text-destructive">Use up to 50 titles with a maximum of 200 characters each.</p>}
                    {bulk.isError && <p role="alert" className="text-sm text-destructive">{bulk.error.message}</p>}
                    <DialogFooter>
                        <Button type="submit" disabled={!titles.length || invalid || bulk.isPending}>
                            {bulk.isPending ? "Adding todos…" : "Add todos"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    )
}