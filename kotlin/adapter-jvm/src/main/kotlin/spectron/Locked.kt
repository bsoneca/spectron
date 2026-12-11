package spectron

import spectron.kernel.Cmd

/**
 * A code that holds one lock across a whole command, its outside calls included: a held command keeps the lock, so a second command that needs it makes no progress. The adapter that stands for it
 * (`cancel-fixed-locked`) is how an interleaved row meets a deadlock of the pair at a point, with the code the other adapters stand for.
 */
class Locked(private val inner: Adapter) : Adapter by inner {
    private val lock = Any()
    override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply = synchronized(lock) { inner.apply(cmd, now, variant, points) }
}
