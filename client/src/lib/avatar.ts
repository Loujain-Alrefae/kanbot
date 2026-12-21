const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function initialsForName(name: string) {
    return name.trim().split(/\s+/u).slice(0, 2)
        .map((word) => graphemes.segment(word)[Symbol.iterator]().next().value?.segment ?? "")
        .join("").toUpperCase() || "?"
}

export function avatarColorIndex(userId: string, colors: number) {
    let value = 0
    for (const point of userId) value = Math.imul(value, 31) + point.codePointAt(0)!
    return (value >>> 0) % colors
}
