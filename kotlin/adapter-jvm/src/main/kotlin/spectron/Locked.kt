package spectron

import spectron.kernel.Cmd
import java.util.concurrent.locks.ReentrantLock

/**
 * A code that holds one lock across a whole command, its outside calls included: a held command keeps the lock, so a second command that needs it makes no progress until the first has
 * ended. That is not a hang: the pair runs in the order A;B. The adapter that stands for it (`cancel-fixed-locked`) is how an interleaved row meets a command that waits for another.
 */
class Locked(private val inner: Adapter) : Adapter by inner {
    private val lock = ReentrantLock()
    override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
        lock.lockInterruptibly()
        try { return inner.apply(cmd, now, variant, points) } finally { lock.unlock() }
    }
}

/**
 * A code with two locks taken in opposite orders: the command run beside a held one (the thread `spectron-B`) takes `y` and then `x`; any other takes `x` for the whole command and `y` once
 * it has made its first outside call. A held at that call has `x`; B takes `y` and waits for `x`; when A goes on it waits for `y`: a cycle, nothing progresses. The adapter that stands for it
 * (`cancel-fixed-cycle`) is how an interleaved row meets a real deadlock of the pair at a point.
 */
class LockCycle(private val inner: Adapter) : Adapter by inner {
    private val x = ReentrantLock()
    private val y = ReentrantLock()
    override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
        if (Thread.currentThread().name == "spectron-B") {
            y.lockInterruptibly()
            try {
                x.lockInterruptibly()
                try { return inner.apply(cmd, now, variant, points) } finally { x.unlock() }
            } finally { y.unlock() }
        }
        x.lockInterruptibly()
        var tookY = false
        try {
            return inner.apply(cmd, now, variant, Points { label ->
                points.point(label)
                if (!tookY) { y.lockInterruptibly(); tookY = true }
            })
        } finally {
            if (tookY) y.unlock()
            x.unlock()
        }
    }
}
