
import { useEffect, useRef, type ReactNode } from "react"
import icon from "@/assets/kanbot-icon.svg"
import { ThemeToggle } from "@/components/ThemeToggle"

interface AuthLayoutProps {
    title: string
    subtitle: string
    children: ReactNode
    footer?: ReactNode
    focusHeading?: boolean
}

export function AuthLayout({
    title,
    subtitle,
    children,
    footer,
    focusHeading = true,
}: AuthLayoutProps) {
    const heading = useRef<HTMLHeadingElement>(null)

    useEffect(() => {
        if (focusHeading) {
            heading.current?.focus({ preventScroll: true })
        }
    }, [title, focusHeading])

    return (
        <main className="relative flex min-h-dvh items-center justify-center p-4 py-8">
            <ThemeToggle
                variant="outline"
                className="absolute top-[max(1rem,env(safe-area-inset-top))] right-4 size-10"
            />

            <section className="w-full max-w-md rounded-2xl border bg-card p-6 text-card-foreground sm:p-8">
                <div className="flex items-center justify-center gap-2.5">
                    <img src={icon} alt="" width={32} height={32} />
                    <span className="font-display text-2xl font-extrabold tracking-tight">
                        Kanbot
                    </span>
                </div>

                <h1
                    ref={heading}
                    tabIndex={-1}
                    className="mt-6 text-center text-2xl font-extrabold tracking-tight"
                >
                    {title}
                </h1>

                <p className="mb-6 mt-1 text-center text-sm text-muted-foreground">
                    {subtitle}
                </p>

                {children}

                {footer && (
                    <p className="mt-6 text-center text-sm text-muted-foreground">
                        {footer}
                    </p>
                )}

                <div className="mt-4 text-center">
                    <a
                        href="/privacy-policy/index.html"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded-sm text-xs text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-4"
                    >
                        Privacy Policy
                    </a>
                </div>
            </section>
        </main>
    )
}
