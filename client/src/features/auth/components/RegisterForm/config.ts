import { z } from "zod"

export const registrationEmailSchema = z.object({
    email: z.string().trim().toLowerCase()
        .pipe(z.email("Enter a valid email address.").max(254, "Use 254 characters or fewer.")),
})

export const registerSchema = z.object({
    ...registrationEmailSchema.shape,
    name: z.string().trim().min(1, "Enter your name.").max(80, "Use 80 characters or fewer."),
    password: z.string().min(8, "Use at least 8 characters.").max(200, "Use 200 characters or fewer."),
    confirmPassword: z.string().min(1, "Confirm your password."),
}).refine((value) => value.password === value.confirmPassword, {
    message: "Passwords do not match.",
    path: ["confirmPassword"],
})

export type RegistrationEmailValues = z.infer<typeof registrationEmailSchema>
export type RegisterValues = z.infer<typeof registerSchema>
