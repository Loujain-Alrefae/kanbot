import { describe, expect, it } from "vitest"
import { ApiError } from "@/api/client"
import { authFailure } from "./auth-feedback"
import { authLink, safeAuthDestination } from "./destination"
import { registrationEmailSchema, registerSchema } from "../components/RegisterForm/config"

describe("auth destination", () => {
    it.each(["https://outside.test", "//outside.test", "/\\outside.test", "///projects", "/%2foutside.test",
        "/projects/%5Coutside", "/projects/%252foutside", "/login", "/register/verify", "/projects/a\n/b"])(
        "rejects %s",
        (value) => expect(safeAuthDestination(value)).toBeNull(),
    )

    it("keeps local project routes and drops fragments", () => {
        expect(safeAuthDestination("/projects/abc/sprints/xyz?view=compact#token=private")).toBe(
            "/projects/abc/sprints/xyz?view=compact",
        )
        expect(safeAuthDestination("/verify-email?token=private#token=private")).toBe("/verify-email")
        expect(safeAuthDestination("/invitations/view#token=private")).toBe("/invitations/view")
        expect(authLink("/login", "//outside.test")).toBe("/login")
    })
})

describe("registration input", () => {
    it("normalizes email without requiring credentials", () => {
        expect(registrationEmailSchema.parse({ email: " OWNER@EXAMPLE.TEST " })).toEqual({ email: "owner@example.test" })
        expect(registrationEmailSchema.safeParse({ email: "wrong" }).success).toBe(false)
    })

    it("enforces the name, password and password confirmation policy", () => {
        expect(registerSchema.safeParse({ email: "owner@example.test", name: " ", password: "pass", confirmPassword: "different" }).success).toBe(false)
        expect(registerSchema.safeParse({ email: "owner@example.test", name: "Name", password: "0123456789", confirmPassword: "0123456789" }).success).toBe(true)
        expect(registerSchema.safeParse({ email: "owner@example.test", name: "x".repeat(81), password: "x".repeat(201), confirmPassword: "x".repeat(201) }).success).toBe(false)
    })
})

describe("auth recovery messaging", () => {
    it("preserves uncertainty on confirmation and account writes", () => {
        expect(authFailure(new ApiError(0, "TIMEOUT", "unsafe details"), "confirm").restart).toBe(true)
        expect(authFailure(new ApiError(500, "COMMIT_UNKNOWN", "unsafe details"), "complete").message).toContain(
            "whether your account was created",
        )
        expect(authFailure(new ApiError(400, "VALIDATION_ERROR", "raw details"), "verify").message).toContain(
            "different session",
        )
    })

    it("honors the server's retry delay and keeps public failures generic", () => {
        expect(authFailure(new ApiError(429, "RATE_LIMITED", "ignored", [], 300_000), "start").retryAfterMs).toBe(300_000)
        expect(authFailure(new ApiError(409, "CONFLICT", "Account exists"), "start").message).not.toContain("exists")
    })
})
