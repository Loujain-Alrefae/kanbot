import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { PasswordField } from "../PasswordField"
import { registerSchema, type RegisterValues } from "./config"

interface RegisterFormProps {
    email?: string
    pending: boolean
    blocked?: boolean
    onSubmit(values: RegisterValues): void
}

export function RegisterForm({ email, pending, blocked, onSubmit }: RegisterFormProps) {
    const { register, handleSubmit, formState: { errors } } = useForm<RegisterValues>({
        resolver: zodResolver(registerSchema),
        defaultValues: { email: email ?? "", name: "", password: "", confirmPassword: "" },
    })

    return (
        <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
            <div className="space-y-2">
                <label htmlFor="registration-name" className="text-sm font-medium">Full name</label>
                <Input id="registration-name" autoComplete="name" className="h-11"
                    aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "registration-name-error" : undefined}
                    {...register("name")} />
                {errors.name && <p id="registration-name-error" className="text-sm text-destructive">{errors.name.message}</p>}
            </div>

            <div className="space-y-2">
                <label htmlFor="registration-email" className="text-sm font-medium">Email address</label>
                <Input id="registration-email" type="email" autoComplete="email" className="h-11"
                    aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? "registration-email-error" : undefined}
                    {...register("email")} />
                {errors.email && <p id="registration-email-error" className="text-sm text-destructive">{errors.email.message}</p>}
            </div>

            <div className="space-y-2">
                <label htmlFor="registration-password" className="text-sm font-medium">Password</label>
                <PasswordField id="registration-password" autoComplete="new-password" aria-invalid={Boolean(errors.password)}
                    aria-describedby={errors.password ? "registration-password-hint registration-password-error" : "registration-password-hint"}
                    {...register("password")} />
                <p id="registration-password-hint" className="text-sm text-muted-foreground">Use 8 to 200 characters.</p>
                {errors.password && <p id="registration-password-error" className="text-sm text-destructive">{errors.password.message}</p>}
            </div>

            <div className="space-y-2">
                <label htmlFor="registration-confirm-password" className="text-sm font-medium">Confirm password</label>
                <PasswordField id="registration-confirm-password" autoComplete="new-password"
                    aria-invalid={Boolean(errors.confirmPassword)}
                    aria-describedby={errors.confirmPassword ? "registration-confirm-error" : undefined}
                    {...register("confirmPassword")} />
                {errors.confirmPassword && <p id="registration-confirm-error" className="text-sm text-destructive">{errors.confirmPassword.message}</p>}
            </div>

            <Button type="submit" className="h-11 w-full" disabled={pending || blocked}>
                {pending ? "Creating account…" : "Create account"}
            </Button>
        </form>
    )
}
