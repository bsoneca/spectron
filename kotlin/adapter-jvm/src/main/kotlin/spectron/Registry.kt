package spectron

import spectron.adapters.CancelAdapter
import spectron.adapters.EnvWriter
import spectron.adapters.SignupAdapter
import standin.signup.Rules

/** How to build an adapter and which flags (one boolean choice of the code each) can be flipped to make a mutant of it: `base~flag`. */
class Build(val flags: List<String>, val stall: Boolean = true, val make: (name: String, flip: String?) -> Adapter)

private fun signup(rules: Rules, keyTie: Boolean = false) = Build(listOf("skipTrusted", "reuse", "claimBeforeSend", "verdictByReference", "compensateFailedSend")) { name, flip ->
    SignupAdapter(name, when (flip) {
        null -> rules
        "skipTrusted" -> rules.copy(skipTrusted = !rules.skipTrusted)
        "reuse" -> rules.copy(reuse = !rules.reuse)
        "claimBeforeSend" -> rules.copy(claimBeforeSend = !rules.claimBeforeSend)
        "verdictByReference" -> rules.copy(verdictByReference = !rules.verdictByReference)
        "compensateFailedSend" -> rules.copy(compensateFailedSend = !rules.compensateFailedSend)
        else -> throw ReplayError("unknown flag $flip")
    }, keyTie)
}

/** `guardTransient`: the cancel's transient write is conditional; `conditionalWrite` (only where other writers write through the repository): their write is conditional. */
private fun cancel(guardTransient: Boolean, envWriter: EnvWriter = EnvWriter.ATOMIC, suspend: Boolean = false) =
    Build(listOf("guardTransient") + if (envWriter == EnvWriter.ATOMIC) emptyList() else listOf("conditionalWrite"), stall = !suspend) { name, flip ->
        CancelAdapter(
            name, if (flip == "guardTransient") !guardTransient else guardTransient,
            when (flip) {
                null, "guardTransient" -> envWriter
                "conditionalWrite" -> if (envWriter == EnvWriter.CONDITIONAL) EnvWriter.READ_THEN_WRITE else EnvWriter.CONDITIONAL
                else -> throw ReplayError("unknown flag $flip")
            },
            suspend,
        )
    }

private val builds: Map<String, Build> = mapOf(
    "signup-v1" to signup(Rules.V1),
    "signup-v1-keytie" to signup(Rules.V1, keyTie = true), // the same code on a database that orders equal created_at by request key
    "signup-fixed" to signup(Rules.V2_FIXED),
    "signup-fixed2" to signup(Rules.V2_FIXED2),
    "signup-fixed3" to signup(Rules.V2_FIXED3), // signup-fixed2 with an idempotency key on the send: a lost answer is not sent twice on retry
    "signup-lookup" to signup(Rules.V2_LOOKUP), // signup-fixed2 that looks a failed send up at the provider: a lost answer is kept, a send still in flight is not found
    "signup-fixed4" to signup(Rules.V2_FIXED4), // signup-fixed3 that gives the send up after a deadline of its own
    "signup-keepclaim" to signup(Rules.V2_KEEPCLAIM), // signup-fixed4 that keeps the claim when its own deadline gave the send up
    "cancel-v1" to cancel(guardTransient = false),
    "cancel-fixed" to cancel(guardTransient = true),
    "cancel-fixed-env-rw" to cancel(guardTransient = true, envWriter = EnvWriter.READ_THEN_WRITE), // the other writers read, then write what the row holds
    "cancel-fixed-env-cas" to cancel(guardTransient = true, envWriter = EnvWriter.CONDITIONAL),     // the other writers write only if the row is as they read it
    "cancel-fixed-locked" to Build(emptyList()) { name, flip -> Locked(cancel(guardTransient = true).make(name, flip)) }, // the same cancel under one lock held across a whole command: the second command waits, the pair runs as A;B
    "cancel-fixed-cycle" to Build(emptyList()) { name, flip -> LockCycle(cancel(guardTransient = true).make(name, flip)) }, // the same cancel with two locks taken in opposite orders: a pair at a point is a real deadlock
    "cancel-fixed-suspend" to cancel(guardTransient = true, suspend = true), // the same cancel as cancel-fixed, as a suspend use case over a repository that really suspends
)

/** The adapter of a name; `base~flag` is `base` with that flag flipped (a mutant of the code, see `flagsOf`). */
fun adapterByName(name: String): Adapter {
    val base = name.substringBefore('~')
    val build = builds[base] ?: throw ReplayError("unknown adapter $name")
    val flag = if ('~' in name) name.substringAfter('~') else null
    if (flag != null && flag !in build.flags) throw ReplayError("adapter $base has no flag $flag (flags: ${build.flags.joinToString(", ")})")
    return build.make(name, flag)
}

/** Whether the adapter of a name can hold an outside call unanswered (`{stall:k}`): a suspend use case cannot (the adapter cannot see a coroutine's cancellation). */
fun stallsOf(name: String): Boolean = (builds[name.substringBefore('~')] ?: throw ReplayError("unknown adapter $name")).stall

/** The flags of a base adapter that `base~flag` can flip, in a stable order. */
fun flagsOf(base: String): List<String> = (builds[base] ?: throw ReplayError("unknown adapter $base")).flags


/** The names of the adapters of this library, in a stable order. */
fun adapterNames(): List<String> = builds.keys.sorted()
