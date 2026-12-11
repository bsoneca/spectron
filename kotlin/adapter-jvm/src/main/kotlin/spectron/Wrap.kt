package spectron

import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import kotlin.coroutines.Continuation

/** Told after a wrapped call returned (`failure` null) or threw. For a suspend call: after it resumed with a value or an exception. */
fun interface Done { fun done(label: String, result: Any?, failure: Throwable?) }

object Wrap {
    /**
     * A port as the use case sees it: every call first reports `Iface.method` to `points`, then goes to `real`.
     * The use case sees the real result or the real exception (never an InvocationTargetException).
     *
     * A `suspend` method (its last parameter is a `Continuation`) is proxied the same way: the point fires on the calling thread before
     * the call, and a real suspension passes through (the proxy returns COROUTINE_SUSPENDED as the real port did). With `done`, the
     * continuation is wrapped so `done` fires when the real port resumes it, on whichever thread does; a call that returned at once
     * fires `done` at once.
     *
     * Limits: java.lang.reflect.Proxy proxies interfaces only (no class-based beans); a method returning a Flow is a plain call to it;
     * a method name mangled by an inline-class parameter loses the part after `-` in its label.
     */
    fun <T : Any> port(iface: Class<T>, real: T, points: Points, done: Done? = null): T {
        val handler = java.lang.reflect.InvocationHandler { _, method, args ->
            val actual = args ?: emptyArray()
            if (method.declaringClass == Any::class.java) return@InvocationHandler try { method.invoke(real, *actual) } catch (e: InvocationTargetException) { throw e.targetException }
            val label = "${iface.simpleName}.${method.name.substringBefore('-')}"
            points.point(label)
            val suspending = method.parameterTypes.lastOrNull() == Continuation::class.java
            val sent = if (suspending && done != null) actual.copyOf().also { it[it.size - 1] = resuming(label, it.last() as Continuation<Any?>, done) } else actual
            try {
                val result = method.invoke(real, *sent)
                // a suspending call that really suspended reports through the wrapped continuation, not here
                if (done != null && !(suspending && result === kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED)) done.done(label, result, null)
                result
            } catch (e: InvocationTargetException) {
                done?.done(label, null, e.targetException)
                throw e.targetException
            }
        }
        return iface.cast(Proxy.newProxyInstance(iface.classLoader, arrayOf(iface), handler))
    }

    private fun resuming(label: String, inner: Continuation<Any?>, done: Done): Continuation<Any?> = object : Continuation<Any?> {
        private val resumed = java.util.concurrent.atomic.AtomicBoolean()
        override val context get() = inner.context
        override fun resumeWith(result: Result<Any?>) {
            // a continuation resumes once: a second resume is a defect of the port, never silently run twice
            if (!resumed.compareAndSet(false, true)) throw IllegalStateException("the continuation of $label was resumed twice")
            done.done(label, result.getOrNull(), result.exceptionOrNull())
            inner.resumeWith(result)
        }
    }
}
