import { describe, expect, it } from "vitest"
import { otpDigits } from "./otp"

describe("OTP input", () => {
    it("preserves leading zeroes", () => expect(otpDigits("012345")).toBe("012345"))
    it("normalizes Arabic and Persian numerals", () => expect(otpDigits("\u0660\u0661\u06f2\u06f345")).toBe("012345"))
    it("strips separators and non-digits", () => expect(otpDigits("12 - ab* 3456")).toBe("123456"))
})