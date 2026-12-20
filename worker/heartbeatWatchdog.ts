/**
 * Keeps the persistent agent worker from becoming a silent zombie.
 *
 * The worker runs on Railway with the default "restart on failure" policy, but it
 * previously never exited: heartbeat errors were logged and swallowed, and a database
 * call that never returned (for example on a dropped connection) blocked every later
 * heartbeat. The process stayed up, wolv.space showed "Agent offline", and Railway saw
 * nothing to restart. The watchdog bounds each heartbeat and exits the process once no
 * heartbeat has succeeded for a while, so the host restarts it with a fresh connection.
 */

export const HEARTBEAT_TIMEOUT_MS = 20_000
export const HEARTBEAT_STALL_EXIT_MS = 3 * 60_000

export class HeartbeatTimeoutError extends Error {
    constructor(ms: number) {
        super(`Heartbeat did not finish within ${Math.round(ms / 1000)}s`)
        this.name = "HeartbeatTimeoutError"
    }
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HeartbeatTimeoutError(ms)), ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function createHeartbeatWatchdog(options: { stallMs?: number; now?: () => number } = {}) {
    const stallMs = options.stallMs ?? HEARTBEAT_STALL_EXIT_MS
    const now = options.now ?? Date.now
    let lastSuccessAt = now()
    return {
        recordSuccess() { lastSuccessAt = now() },
        msSinceSuccess() { return now() - lastSuccessAt },
        isStalled() { return now() - lastSuccessAt >= stallMs },
    }
}
