import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { otpDigits, otpLength } from "../lib/otp"

export function OtpForm({ label, pending, blocked, invalid, onVerify }: {
    label: string
    pending: boolean
    blocked?: boolean
    invalid?: boolean
    onVerify(code: string): void
}) {
    const group = useId()
    const inputs = useRef<(HTMLInputElement | null)[]>([])
    const [digits, setDigits] = useState<string[]>(() => Array(otpLength).fill(""))
    const code = digits.join("")
    const valid = code.length === otpLength

    useEffect(() => {
        inputs.current[0]?.focus({ preventScroll: true })
    }, [])

    function enter(index: number, value: string) {
        const numeric = otpDigits(value).slice(0, otpLength)
        if (!numeric) return
        const start = numeric.length === otpLength ? 0 : index
        setDigits((current) => current.map((digit, position) => numeric[position - start] ?? digit))
        inputs.current[Math.min(start + numeric.length, otpLength - 1)]?.focus()
    }

    function handleKey(event: KeyboardEvent<HTMLInputElement>, index: number) {
        const { key } = event
        if (key === "ArrowLeft" || key === "ArrowRight") {
            event.preventDefault()
            inputs.current[index + (key === "ArrowLeft" ? -1 : 1)]?.focus()
        }
        if (key === "Backspace" || key === "Delete") {
            event.preventDefault()
            const target = key === "Backspace" && !digits[index] ? Math.max(0, index - 1) : index
            setDigits((current) => current.map((digit, position) => position === target ? "" : digit))
            inputs.current[target]?.focus()
        }
    }

    return (
        <form className="space-y-4" onSubmit={(event) => {
            event.preventDefault()
            if (valid && !pending && !blocked) onVerify(code)
        }}>
            <fieldset className="min-w-0 space-y-2" disabled={pending}>
                <legend id={group} className="text-sm font-medium">Verification code</legend>
                <div dir="ltr" aria-labelledby={group} className="grid grid-cols-6 gap-1.5 sm:gap-2">
                    {digits.map((digit, index) => (
                        <Input key={index} id={index ? "email-code-" + (index + 1) : "email-code"}
                            data-otp-digit autoComplete={index === 0 ? "one-time-code" : "off"}
                            type="text" inputMode="numeric" value={digit} aria-invalid={invalid || undefined}
                            aria-label={"Digit " + (index + 1) + " of " + otpLength}
                            ref={(input) => { inputs.current[index] = input }}
                            className={cn("aspect-square h-auto w-full min-w-0 rounded-lg p-0 text-center text-lg font-semibold",
                                "focus-visible:border-primary focus-visible:ring-primary/40")}
                            onFocus={(event) => event.currentTarget.select()}
                            onClick={(event) => event.currentTarget.select()}
                            onKeyDown={(event) => handleKey(event, index)}
                            onPaste={(event) => { event.preventDefault(); enter(index, event.clipboardData.getData("text")) }}
                            onChange={(event) => {
                                const input = event.nativeEvent
                                const value = input instanceof InputEvent && input.inputType === "insertText" && input.data?.length === 1
                                    ? input.data : event.target.value
                                if (value) enter(index, value)
                                else setDigits((current) => current.map((entry, position) => position === index ? "" : entry))
                            }} />
                    ))}
                </div>
            </fieldset>
            <Button className="h-11 w-full" type="submit" disabled={!valid || pending || blocked}>
                {pending ? "Verifying…" : label}
            </Button>
        </form>
    )
}