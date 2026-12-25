import { lazy, Suspense } from "react"
import type { MarkdownProps } from "./MarkdownContent"

const MarkdownContent = lazy(() => import("./MarkdownContent"))

export function Markdown(props: MarkdownProps) {
    return (
        <Suspense fallback={<span role="status" className="text-sm text-muted-foreground">Loading formatted text...</span>}>
            <MarkdownContent {...props} />
        </Suspense>
    )
}
