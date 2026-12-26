export class MoveCancelled extends Error {
    constructor() {
        super("A previous move failed. Wait for the task to refresh.")
    }
}

type FinishProjection = (failed: boolean) => void

export class TodoMoveQueue {
    private readonly tails = new Map<string, Promise<void>>()
    private readonly failed = new Set<string>()
    private pending = 0
    private revision = 0
    private refresh?: Promise<void>

    isSynchronizing(id: string) {
        return this.failed.has(id)
    }

    async run(id: string, send: () => Promise<void>, synchronize: () => Promise<unknown>,
        stage?: () => FinishProjection) {
        if (this.failed.has(id)) throw new MoveCancelled()
        const finish = stage?.()
        const previous = this.tails.get(id)
        const request = previous
            ? previous.then(send, () => { throw new MoveCancelled() })
            : Promise.resolve().then(send)
        this.tails.set(id, request)
        this.pending++
        this.revision++

        try {
            await request
            finish?.(false)
        } catch (error) {
            this.failed.add(id)
            finish?.(true)
            throw error
        } finally {
            if (this.tails.get(id) === request) this.tails.delete(id)
            if (--this.pending === 0) {
                await (this.refresh ??= this.refreshWhenIdle(synchronize).finally(() => { this.refresh = undefined }))
            }
        }
    }

    private async refreshWhenIdle(synchronize: () => Promise<unknown>) {
        while (this.pending === 0) {
            const revision = this.revision
            await synchronize()
            if (this.revision === revision) {
                this.failed.clear()
                return
            }
        }
    }
}

interface Projection<T> {
    id: string
    apply: (data: T) => T
    pending: boolean
}

/** Rebuild the view after a failure so rollback cannot erase another task's move. */
export class MoveProjection<T> {
    private entries: Projection<T>[] = []
    private base: T

    constructor(base: T) {
        this.base = base
    }

    add(id: string, apply: (data: T) => T) {
        const entry = { id, apply, pending: true }
        this.entries.push(entry)
        return (failed: boolean) => {
            if (failed) this.entries = this.entries.filter((move) => move.id !== id || !move.pending)
            else entry.pending = false
            // Fold confirmed prefixes into the base without replaying them on every later rollback.
            while (this.entries.length && !this.entries[0].pending) {
                this.base = this.entries.shift()!.apply(this.base)
            }
        }
    }

    get current() {
        return this.entries.reduce((data, move) => move.apply(data), this.base)
    }

    get idle() {
        return this.entries.length === 0
    }
}
