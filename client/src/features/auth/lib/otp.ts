export const otpLength = 6

export function otpDigits(value: string) {
    return value.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) & 15))
        .replace(/[^0-9]/g, "")
}