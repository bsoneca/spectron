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
     *
     * After a call returned (a suspend call: after it resumed with a value), `points.returned` is told; when it throws `LostResponse` the use case
     * sees `lost(label)` instead (the per-port type of a lost answer, e.g. the client's own timeout), or the `LostResponse` itself without a factory.
     * `done` is told the real outcome first. A checked exception from `lost` must be declared by the port method (`@Throws`), or the Proxy
     * wraps it in an UndeclaredThrowableException.
     */
    fun <T : Any> port(iface: Class<T>, real: T, points: Points, done: Done? = null, lost: ((String) -> Throwable)? = null): T {
        val handler = java.lang.reflect.InvocationHandler { _, method, args ->
            val actual = args ?: emptyArray()
            if (method.declaringClass == Any::class.java) return@InvocationHandler try { method.invoke(real, *actual) } catch (e: InvocationTargetException) { throw e.targetException }
            val label = "${iface.simpleName}.${method.name.substringBefore('-')}"
            points.point(label)
            val suspending = method.parameterTypes.lastOrNull() == Continuation::class.java
            val sent = if (suspending) actual.copyOf().also { it[it.size - 1] = resuming(label, it.last() as Continuation<Any?>, points, done, lost) } else actual
            val result = try {
                method.invoke(real, *sent)
            } catch (e: InvocationTargetException) {
                done?.done(label, null, e.targetException)
                throw e.targetException
            }
            // a suspending call that really suspended reports through the wrapped continuation, not here
            if (!(suspending && result === kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED)) {
                done?.done(label, result, null)
                try { points.returned(label) } catch (e: LostResponse) { throw lost?.invoke(label) ?: e }
            }
            result
        }
        return iface.cast(Proxy.newProxyInstance(iface.classLoader, arrayOf(iface), handler))
    }

    private fun resuming(label: String, inner: Continuation<Any?>, points: Points, done: Done?, lost: ((String) -> Throwable)?): Continuation<Any?> = object : Continuation<Any?> {
        private val resumed = java.util.concurrent.atomic.AtomicBoolean()
        override val context get() = inner.context
        override fun resumeWith(result: Result<Any?>) {
            // a continuation resumes once: a second resume is a defect of the port, never silently run twice
            if (!resumed.compareAndSet(false, true)) throw IllegalStateException("the continuation of $label was resumed twice")
            done?.done(label, result.getOrNull(), result.exceptionOrNull())
            if (result.isSuccess) {
                try { points.returned(label) } catch (e: LostResponse) { inner.resumeWith(Result.failure(lost?.invoke(label) ?: e)); return }
            }
            inner.resumeWith(result)
        }
    }
}
