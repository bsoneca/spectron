package spectron

import spectron.kernel.Cmd
import spectron.kernel.describe
import spectron.kernel.Expr
import spectron.kernel.Kernel
import spectron.kernel.Outcome
import spectron.kernel.Program
import spectron.kernel.Projection
import spectron.kernel.Ref
import spectron.kernel.Spec
import spectron.kernel.World
import spectron.kernel.PropDef
import java.security.MessageDigest

/** One command and the real input (variant) it was run with. */
data class Act(val cmd: Cmd, val variant: String = "")

data class ReplayBounds(val depth: Int, val prefix: Int, val suffix: Int)

sealed interface Failure
/** The first difference of a sequential replay: `path` is a shortest sequence. */
data class SeqFailure(val path: List<Act>) : Failure

/**
 * NO_SERIAL_ORDER: the observed world is no serial order's; REPLIES_ONLY: it is, but a reply is not; HANG; SUFFIX: the pair conforms,
 * a sequential continuation does not; STAYS: the pair conforms (or differs in replies only), but while A was parked a row sat in a
 * `stays` state that A's write then took it out of.
 */
enum class PairKind { NO_SERIAL_ORDER, REPLIES_ONLY, HANG, SUFFIX, STAYS }

/**
 * What an outside call that may fail must leave behind: nothing (`unchanged`), or a state the same command can be run again from (`retryable`).
 * With `lost` the call may also be made, take its effect and have its answer lost; with `late` it may also time out before it takes effect and take it
 * after the command; the only rule for either is retryable. With `stall` it may also never answer, until the code gives it up by its own deadline, and is then judged
 * by `after` as a failure before the call is.
 */
data class FaultRule(val after: After, val lost: Boolean = false, val late: Boolean = false, val stall: Boolean = false) { enum class After { UNCHANGED, RETRYABLE } }

/** An event the outside world sends only in answer to an effect, to the instance that emitted it. */
data class Reaction(val effect: String, val event: String)

/** An interleaved difference: the prefix, then A parked before its k-th call while B ran. */
data class InterFailure(
    val kind: PairKind, val prefix: List<Act>, val a: Act, val b: Act, val k: Int, val parkedAt: String,
    val detail: String = "", val suffix: List<Act> = emptyList(),
    /** The effect of A that B answers (B is a reaction): only the order A;B is serial. */
    val reaction: String? = null,
    /** B made no progress while A was held (it waits for what A holds): A ran first, then B, and only the order A;B is serial. */
    val blocked: Boolean = false,
) : Failure

/** The first command that, with its k-th outside call failing before it reached the outside, left what `rule` forbids. */
data class FaultFailure(
    val prefix: List<Act>, val act: Act, val k: Int, val label: String, val rule: FaultRule,
    val reply: Reply, val retry: Reply?, val expected: Projection, val observed: Projection,
    /** The difference is in the first reply: the code said applied where the specification does not apply, or the world it left is not the specification's after an applied reply. */
    val afterReply: Boolean = false,
    /** The k-th call took effect and its answer was lost (the other kind of fault): `rule` is then retryable. */
    val lost: Boolean = false,
    /** The k-th call timed out before it took effect and took it after the command (the third kind of fault): `rule` is then retryable. */
    val late: Boolean = false,
    /** The k-th call never answered: how it ended ("cancelled", "abandoned" or "hung": the code gave it up by no deadline within [bound] ms); `rule` is then the label's own. */
    val stall: String? = null,
    val bound: Long = 0,
) : Failure

class Stats {
    var states = 0L          // product states (specification world x code fingerprint) visited by the sequential/prefix search
    var suffixStates = 0L    // the same, for the sequential suffixes after conforming pairs
    var commands = 0L        // commands replayed (each apply of a command, dry runs not counted)
    var pairs = 0L           // (A, B) pairs interleaved
    var runs = 0L            // pairs x points: scheduler runs
    var noCall = 0L          // A steps that make no outside call, so there is nothing to park at
    var faults = 0L          // fault mode: outside calls made to fail
    val injected = HashMap<String, Long>() // fault mode: how often each label was made to fail
    var lost = 0L            // fault mode: outside calls made and then given a lost answer
    val lostTold = HashSet<String>() // fault mode: labels with a lost answer that left a world other than the failure before the call left
    var late = 0L            // fault mode: outside calls that timed out and took effect after the command
    val lateTold = HashSet<String>() // fault mode: labels with a late effect that left a world other than the failure before the call left
    var stalls = 0L          // fault mode: outside calls held unanswered until the code gave them up
    var stallPass = false    // fault mode: the second pass (the stalls) ran
    var retries = 0L         // fault mode: commands run again after a failure
    var reactionPairs = 0L   // (A, B) pairs where B answers an effect of A
    var reactionRuns = 0L    // reaction pairs x points (only those where A's effect was already made)
    val giveUps = HashMap<String, Long>() // inter: how often each declared give-up (an env writer's abort, check.cue `aborts`) happened
}

/** The replay of check 2: sequential and interleaved (one preemption). */
class Replay(
    private val program: Program,
    private val adapter: Adapter,
    private val exclude: Map<String, Set<String>>,
    private val bounds: ReplayBounds,
    /** Interleaved only: do not stop at the first world difference; count every differing pair x point by its first difference. */
    private val all: Boolean = false,
    private val scheduler: Scheduler = Scheduler(),
    /** Fault mode: the outside calls (by label `Iface.method`) that may fail before they reach the outside, and what must hold after. */
    private val faultRules: Map<String, FaultRule> = emptyMap(),
    /** Interleaved: events answered to an effect of A, run only after A has made that effect. */
    val reactions: List<Reaction> = emptyList(),
    /** Env events whose writer may give up (abort) on a lost race, declared in check.cue (`aborts`): an abort of any other env event is a difference. */
    val aborts: Set<String> = emptySet(),
) {
    val kernel = Kernel(program)
    val stats = Stats()
    val declaredAborts: Set<String> get() = aborts

    /** Fault mode: some label is declared lost. */
    val losesDeclared: Boolean get() = faultRules.values.any { it.lost }

    /** Fault mode: some label is declared stalled. */
    val stallsDeclared: Boolean get() = faultRules.values.any { it.stall }

    /** Whether the search counts its states and commands (the stall pass walks the same states again and does not). */
    private var counting = true

    /** Fault mode: some label is declared late. */
    val latesDeclared: Boolean get() = faultRules.values.any { it.late }

    init { Exclusions.refuse(program, exclude) }

    private class Entry(val idx: Int, val world: World, val snap: Any, val remaining: Int)

    private fun digest(world: World, fingerprint: String): Pair<Long, Long> {
        val d = MessageDigest.getInstance("MD5").digest((world.key() + "\u0001" + fingerprint).toByteArray())
        var a = 0L; var b = 0L
        for (i in 0 until 8) { a = (a shl 8) or (d[i].toLong() and 0xff); b = (b shl 8) or (d[8 + i].toLong() and 0xff) }
        return a to b
    }

    private fun matches(reply: Reply, out: Outcome) = when (reply) {
        is Reply.Applied -> out.applied
        is Reply.Refused -> !out.applied
        is Reply.Aborted -> false
        is Reply.Crashed -> false
    }

    /** Breadth-first over (specification world, fingerprint); `seen` maps a product state to the depth still to go from it. */
    private fun bfs(
        world0: World, snap0: Any, fp0: String, depth: Int, base: List<Act>, seen: HashMap<Pair<Long, Long>, Int>, suffix: Boolean,
        onNew: ((World, Any, List<Act>) -> Failure?)? = null,
    ): Failure? {
        val parent = ArrayList<Int>()
        val steps = ArrayList<Act?>()
        fun pathOf(i: Int): List<Act> {
            val out = ArrayList<Act>(); var j = i
            while (parent[j] >= 0) { out += steps[j]!!; j = parent[j] }
            return base + out.reversed()
        }
        fun mark(key: Pair<Long, Long>, remaining: Int): Boolean {
            val prev = seen[key]
            if (prev != null && prev >= remaining) return false
            if (prev == null && counting) { if (suffix) stats.suffixStates++ else stats.states++ }
            seen[key] = remaining
            return true
        }
        if (!mark(digest(world0, fp0), depth)) return null
        parent += -1; steps += null
        val queue = ArrayDeque<Entry>()
        queue += Entry(0, world0, snap0, depth)
        onNew?.invoke(world0, snap0, base)?.let { return it }
        while (queue.isNotEmpty()) {
            val e = queue.removeFirst()
            if (e.remaining == 0) continue
            val before = e.world.project(exclude)
            for (cmd in kernel.enabledCommands(e.world)) for (variant in adapter.variants(cmd)) {
                adapter.restore(e.snap)
                val step = Act(cmd, variant)
                val reply = adapter.apply(cmd, e.world.now.toInt(), variant, Points.NONE)
                if (counting) stats.commands++
                val out = kernel.commit(e.world, cmd)
                val expected = if (out.applied) out.world.project(exclude) else before
                if (!matches(reply, out) || expected != adapter.observe().project(exclude)) return SeqFailure(pathOf(e.idx) + step)
                val fp = adapter.fingerprint()
                if (!mark(digest(out.world, fp), e.remaining - 1)) continue
                val snap = adapter.snapshot()
                parent += e.idx; steps += step
                val idx = parent.size - 1
                queue += Entry(idx, out.world, snap, e.remaining - 1)
                onNew?.invoke(out.world, snap, pathOf(idx))?.let { return it }
            }
        }
        return null
    }

    fun sequential(): Failure? {
        adapter.reset()
        val failure = bfs(kernel.initialWorld(), adapter.snapshot(), adapter.fingerprint(), bounds.depth, emptyList(), HashMap(), false)
        if (failure == null && stats.commands == 0L) throw ReplayError("no command was replayed (replay depth ${bounds.depth}, and no command enabled at the start, or none within it): the row proves nothing")
        return failure
    }

    private val suffixSeen = HashMap<Pair<Long, Long>, Int>()

    /** The first difference in replies alone found by `interleaved()` (null if none): reported beside, or when, no world differs. */
    var repliesOnly: InterFailure? = null
        private set

    /** With `all`: how often each distinct difference was seen, in the order first seen. */
    val distinct = LinkedHashMap<String, Int>()
    private var firstWorldFailure: InterFailure? = null

    fun interleaved(): Failure? {
        adapter.reset()
        val failure = bfs(kernel.initialWorld(), adapter.snapshot(), adapter.fingerprint(), bounds.prefix, emptyList(), HashMap(), false) { w, s, path -> pairs(w, s, path) } ?: firstWorldFailure ?: repliesOnly
        // a run that finished conforming with reactions declared must have run a reaction pair; one that stopped at a difference need not have got there
        if (failure == null && reactions.isNotEmpty() && stats.reactionRuns == 0L)
            throw ReplayError("reactions are declared (${reactions.joinToString { "${it.event} answers ${it.effect}" }}) but no reaction pair ran: no command of this code made the effect, so the row proves nothing about them")
        // a run that found no difference and interleaved no pair at no point tried nothing
        if (failure == null && stats.runs == 0L)
            throw ReplayError("no pair was interleaved: no command within the prefix depth ${bounds.prefix} makes an outside call to stop at (${stats.noCall} A steps made none), so there is no pair and no preemption point, and the row proves nothing")
        return failure
    }

    /** Fault mode: every command, at every product state up to the prefix depth, with each declared outside call failing in turn. */
    fun faults(): Failure? {
        if (faultRules.isEmpty()) throw ReplayError("no faults declared: pass --check with a `faults` section")
        adapter.reset()
        val failure = bfs(kernel.initialWorld(), adapter.snapshot(), adapter.fingerprint(), bounds.prefix, emptyList(), HashMap(), false) { w, s, path -> faultsAt(w, s, path) }
        if (failure == null && stats.faults == 0L)
            throw ReplayError("faults are declared (${faultRules.keys.joinToString()}) but no outside call was made to fail: no command of this code makes one, so the row proves nothing about them")
        if (failure == null) {
            // each declared label must have been failed: a label no call of the code carries (a misspelling, another adapter's naming) would pass for nothing
            val never = faultRules.keys.filter { it !in stats.injected }
            if (never.isNotEmpty()) {
                val one = never.size == 1
                throw ReplayError("faults are declared for ${never.joinToString(", ") { "\"$it\"" }}, and no outside call of ${if (one) "that label was" else "those labels were"} made to fail: no command within the bounds makes ${if (one) "such a call" else "such calls"} (a label is the adapter's own text, matched exactly), so the row proves nothing about ${if (one) "it" else "them"}")
            }
            // each label declared lost must have shown a trace: a lost answer that left the world the failure before the call left proves nothing about a lost response
            val silent = faultRules.filter { it.value.lost && it.key !in stats.lostTold }.keys.sorted()
            if (silent.isNotEmpty()) {
                val one = silent.size == 1
                throw ReplayError("lost responses are declared for ${silent.joinToString(", ") { "\"$it\"" }} (check.cue faults lost), and no lost answer of ${if (one) "that call" else "those calls"} left a world other than the one the same call failing before it reached the outside left: the ${if (one) "call's" else "calls'"} effect is not seen (it has none the adapter observes, the code undoes it, or the adapter does not make the call), so the row proves nothing about a lost response")
            }
            // the same for a late effect
            val quiet = faultRules.filter { it.value.late && it.key !in stats.lateTold }.keys.sorted()
            if (quiet.isNotEmpty()) {
                val one = quiet.size == 1
                throw ReplayError("late effects are declared for ${quiet.joinToString(", ") { "\"$it\"" }} (check.cue faults late), and no late call of ${if (one) "that label" else "those labels"} left a world other than the one the same call failing before it reached the outside left: the late effect is not seen (it has none the adapter observes, the outside refuses it once the code gave up, or the adapter does not make the call after the command), so the row proves nothing about a late effect")
            }
            // the stalls come last, once every other fault conforms: each costs the code's deadline in real time, and a report that differs above stays what it was
            if (stallsDeclared) {
                stats.stallPass = true
                counting = false
                try {
                    adapter.reset()
                    return bfs(kernel.initialWorld(), adapter.snapshot(), adapter.fingerprint(), bounds.prefix, emptyList(), HashMap(), false) { w, s, path -> stallsAt(w, s, path) }
                } finally { counting = true }
            }
        }
        return failure
    }

    private fun faultsAt(world: World, snap: Any, prefix: List<Act>): Failure? {
        val now = world.now.toInt()
        val before = world.project(exclude)
        for (cmd in kernel.enabledCommands(world)) for (variant in adapter.variants(cmd)) {
            val act = Act(cmd, variant)
            val labels = ArrayList<String>()
            adapter.restore(snap)
            adapter.apply(cmd, now, variant) { labels += it }
            val out = kernel.commit(world, cmd)
            val specAfter = if (out.applied) out.world.project(exclude) else before
            for ((i, label) in labels.withIndex()) {
                val rule = faultRules[label] ?: continue
                val k = i + 1
                adapter.restore(snap)
                var calls = 0
                var injected = false
                val reply = adapter.apply(cmd, now, variant) { l -> if (++calls == k) { injected = true; throw InjectedFault(l) } }
                if (!injected) throw ReplayError("the command ${cmd.describe()} made fewer outside calls than in its dry run (it did not reach its call $k): the code is nondeterministic, so the replay cannot say anything")
                stats.faults++
                stats.injected.merge(label, 1L, Long::plus)
                val observed = adapter.observe().project(exclude)
                val failObserved = observed
                afterFailure(prefix, act, now, k, label, rule, reply, observed, out, specAfter, before, null)?.let { return it }
                if (rule.lost) unreturned(false, snap, prefix, act, now, k, label, labels, failObserved, out, specAfter)?.let { return it }
                if (rule.late) unreturned(true, snap, prefix, act, now, k, label, labels, failObserved, out, specAfter)?.let { return it }
            }
        }
        return null
    }

    /**
     * What must hold after the k-th call failed before it reached the outside, or never answered and was given up (`stall` says how): the label's own rule,
     * `unchanged` or `retryable` (the same command run again). Null when it holds.
     */
    private fun afterFailure(prefix: List<Act>, act: Act, now: Int, k: Int, label: String, rule: FaultRule, reply: Reply, observed: Projection, out: Outcome, specAfter: Projection, before: Projection, stall: String?): FaultFailure? {
        when (rule.after) {
            FaultRule.After.UNCHANGED -> {
                val want = if (reply is Reply.Applied) specAfter else before
                // a reply of applied is the code's claim that the command took effect: the specification must apply it too
                if (observed != want || (reply is Reply.Applied && !out.applied)) return FaultFailure(prefix, act, k, label, rule, reply, null, want, observed, afterReply = reply is Reply.Applied && !out.applied, stall = stall, bound = scheduler.waitMs)
            }
            FaultRule.After.RETRYABLE -> {
                // a caller told "applied" never retries: that reply must already leave the specification's world
                if (reply is Reply.Applied && (!out.applied || observed != specAfter)) return FaultFailure(prefix, act, k, label, rule, reply, null, specAfter, observed, afterReply = true, stall = stall, bound = scheduler.waitMs)
                // after a stalled call the code's own deadline may retry the call and succeed: told applied (and the world matches), the caller does not retry either
                if (stall != null && reply is Reply.Applied) return null
                stats.retries++
                val retry = adapter.apply(act.cmd, now, act.variant, Points.NONE)
                stats.commands++
                val seen = adapter.observe().project(exclude)
                if (!matches(retry, out) || seen != specAfter) return FaultFailure(prefix, act, k, label, rule, reply, retry, specAfter, seen, stall = stall, bound = scheduler.waitMs)
            }
        }
        return null
    }

    /** Stall pass: every command at every state, with each declared label's call held unanswered until the code gives it up by its own deadline. */
    private fun stallsAt(world: World, snap: Any, prefix: List<Act>): Failure? {
        val now = world.now.toInt()
        val before = world.project(exclude)
        for (cmd in kernel.enabledCommands(world)) for (variant in adapter.variants(cmd)) {
            val act = Act(cmd, variant)
            val labels = ArrayList<String>()
            adapter.restore(snap)
            adapter.apply(cmd, now, variant) { labels += it }
            val out = kernel.commit(world, cmd)
            val specAfter = if (out.applied) out.world.project(exclude) else before
            for ((i, label) in labels.withIndex()) {
                val rule = faultRules[label]?.takeIf { it.stall } ?: continue
                val k = i + 1
                adapter.restore(snap)
                val made = ArrayList<String>()
                val p = StallAt(k, scheduler.waitMs) { made += it }
                val reply = try { adapter.apply(cmd, now, variant, p) } catch (e: Throwable) { Reply.Crashed("threw ${e.javaClass.simpleName}: ${e.message}") }
                p.end()
                if (p.refused) throw ReplayError("${p.stalled}: a suspend call cannot be stalled by this adapter (it cannot see a coroutine's cancellation)")
                checkInjected(cmd, k, label, labels, made, p.stalled, "stalled calls", "stalled")
                if (p.leaked) throw ReplayError("the code kept running after its stalled call was ended (${cmd.describe()}, call $k $label): it wrote, or could write, after the run was given up, so nothing more is run on it")
                stats.stalls++
                val ending = (p.ended ?: StallAt.Ended.HUNG).name.lowercase()
                if (ending == "hung") return FaultFailure(prefix, act, k, label, rule, reply, null, before, before, stall = "hung", bound = scheduler.waitMs)
                val observed = adapter.observe().project(exclude)
                afterFailure(prefix, act, now, k, label, rule, reply, observed, out, specAfter, before, ending)?.let { return it }
            }
        }
        return null
    }

    /**
     * The k-th call of a command, from the same state, with its answer lost after it took effect (`late` false) or timing out before it takes effect and
     * taking it after the command (`late` true); then the retry. Both are judged the same way: only by retryable, on the world once the effect is there.
     * Null when the code conforms.
     */
    private fun unreturned(late: Boolean, snap: Any, prefix: List<Act>, act: Act, now: Int, k: Int, label: String, dry: List<String>, failObserved: Projection, out: Outcome, specAfter: Projection): Failure? {
        val cmd = act.cmd
        adapter.restore(snap)
        val reply: Reply
        val reached: String?
        val made = ArrayList<String>()
        if (late) {
            val p = LateAt(k) { made += it }
            reply = adapter.apply(cmd, now, act.variant, p)
            p.land()
            reached = p.late
        } else {
            val p = LoseAt(k) { made += it }
            reply = adapter.apply(cmd, now, act.variant, p)
            reached = p.lost
        }
        checkInjected(cmd, k, label, dry, made, reached, if (late) "late effects" else "lost answers", if (late) "late" else "lost")
        val observed = adapter.observe().project(exclude)
        if (late) { stats.late++; if (observed != failObserved) stats.lateTold += label } else { stats.lost++; if (observed != failObserved) stats.lostTold += label }
        val rule = FaultRule(FaultRule.After.RETRYABLE, lost = !late, late = late)
        if (reply is Reply.Applied && (!out.applied || observed != specAfter)) return FaultFailure(prefix, act, k, label, rule, reply, null, specAfter, observed, afterReply = true, lost = !late, late = late)
        // a caller told "applied" never retries: that reply already left the specification's world
        if (reply is Reply.Applied) return null
        stats.retries++
        val retry = adapter.apply(cmd, now, act.variant, Points.NONE)
        stats.commands++
        val seen = adapter.observe().project(exclude)
        return if (!matches(retry, out) || seen != specAfter) FaultFailure(prefix, act, k, label, rule, reply, retry, specAfter, seen, lost = !late, late = late) else null
    }

    /** What an item with a call lost, late or stalled must report, as the replay in TypeScript checks it: the call that was, and the first k calls the dry run's. */
    private fun checkInjected(cmd: Cmd, k: Int, label: String, dry: List<String>, made: List<String>, injected: String?, items: String, how: String) {
        if (injected == null) throw ReplayError("the command ${cmd.describe()} made fewer outside calls than in its dry run (it did not reach its call $k): the code is nondeterministic, so the replay cannot say anything")
        if (injected != label) throw ReplayError("the command ${cmd.describe()} made $injected as its call $k, and $label in its dry run: the code is nondeterministic, so the replay cannot say anything")
        if (made.size < k || made.take(k) != dry.take(k)) {
            val with = when (how) { "late" -> "its call $k timed out before it took effect"; "stalled" -> "its call $k stalled"; else -> "the answer of its call $k lost" }
            val tail = when (how) {
                "late" -> "the late call included (the call times out inside the code's port, the command runs on, and the call is made after the command)"
                "stalled" -> "the stalled call included (the call is held inside the code's port until the code gives it up)"
                else -> "the lost call included (the call is made whole inside the code's port, its answer is lost, and the command runs on from there)"
            }
            throw ReplayError("fault injection, $items: the adapter reports for the command ${cmd.describe()} with $with the outside calls [${made.joinToString(", ")}], and its dry run made [${dry.joinToString(", ")}]: the first $k must be the same, $tail")
        }
    }

    private fun reply(r: Ran<Reply>): Reply = when (r) {
        is Ran.Ok -> r.value
        is Ran.Failed -> Reply.Crashed("threw ${r.error.javaClass.simpleName}: ${r.error.message}")
    }

    /** An abort of an env event is a legal give-up only where check.cue declares it (`aborts`); the report then names it. Any other is a crash. */
    fun judged(act: Act, reply: Reply): Reply {
        val event = eventOf(act) ?: return reply
        if (reply !is Reply.Aborted) return reply
        val who = if (act.cmd is Cmd.Env) "the writer of $event" else "the command $event"
        return if (event in aborts) Reply.Aborted("${reply.why}; declared give-up: check.cue aborts $event")
        else Reply.Crashed("$who gave up (${reply.why}), which check.cue does not declare in `aborts`")
    }

    /** The event a command sends or an env writer makes: the name `aborts` declares. */
    private fun eventOf(act: Act): String? = when (val c = act.cmd) { is Cmd.Env -> c.event; is Cmd.Send -> c.event; else -> null }

    private fun pairs(world: World, snap: Any, prefix: List<Act>): Failure? {
        val now = world.now.toInt()
        val steps = kernel.enabledCommands(world).filter { it !is Cmd.Advance }.flatMap { c -> adapter.variants(c).map { Act(c, it) } }
        for (a in steps) {
            val labels = ArrayList<String>()
            val outboxAt = ArrayList<List<spectron.kernel.Out>>() // the code's outbox before each call
            adapter.restore(snap)
            adapter.apply(a.cmd, now, a.variant) { labels += it; if (reactions.isNotEmpty()) outboxAt += adapter.observe().outbox }
            if (labels.isEmpty()) { stats.noCall++; continue }
            for (b in steps) {
                stats.pairs++
                for (k in 1..labels.size) {
                    stats.runs++
                    runPair(world, snap, prefix, a, b, k, labels[k - 1])?.let { return it }
                }
            }
            if (reactions.isNotEmpty()) reactionPairs(world, snap, prefix, a, labels, outboxAt)?.let { return it }
        }
        return null
    }

    /**
     * B answers an effect A makes: the `Send`s the specification enables after A to the instance that emitted the effect,
     * run only at the points where the code has already made it, and judged against the order A;B alone.
     */
    private fun reactionPairs(world: World, snap: Any, prefix: List<Act>, a: Act, labels: List<String>, outboxAt: List<List<spectron.kernel.Out>>): Failure? {
        val out = kernel.commit(world, a.cmd)
        if (!out.applied) return null
        fun count(l: List<spectron.kernel.Out>, e: spectron.kernel.Out) = l.count { it.ref == e.ref && it.effect == e.effect }
        for (effect in out.world.outbox.filter { e -> count(out.world.outbox, e) > count(world.outbox, e) }.distinctBy { it.ref to it.effect }) {
            for (r in reactions.filter { it.effect == effect.effect }) {
                val bs = kernel.enabledCommands(out.world).filterIsInstance<Cmd.Send>().filter { it.machine == effect.ref.machine && it.key == effect.ref.key && it.event == r.event }
                    .flatMap { c -> adapter.variants(c).map { Act(c, it) } }
                for (b in bs) {
                    stats.reactionPairs++
                    for (k in 1..labels.size) {
                        if (count(outboxAt[k - 1], effect) <= count(world.outbox, effect)) continue // A has not made the effect yet
                        stats.reactionRuns++
                        runPair(world, snap, prefix, a, b, k, labels[k - 1], r.effect)?.let { return it }
                    }
                }
            }
        }
        return null
    }

    /** What running a pair serially, in each order the non-aborted commands allow, predicts. */
    private fun Reply.ran() = this is Reply.Applied || this is Reply.Refused

    class Serial(val name: String, val replies: List<Pair<String, String>>, val world: World, val conforms: Boolean)

    fun serials(world: World, a: Act, b: Act, ra: Reply, rb: Reply, observed: Projection, causal: Boolean = false): List<Serial> {
        val orders: List<Pair<String, List<String>>> = when {
            ra.ran() && rb.ran() -> if (causal) listOf("A;B" to listOf("A", "B")) else listOf("A;B" to listOf("A", "B"), "B;A" to listOf("B", "A"))
            ra.ran() -> listOf("A alone (B did not run)" to listOf("A"))
            rb.ran() -> listOf("B alone (A did not run)" to listOf("B"))
            else -> listOf("neither (both did not run)" to emptyList())
        }
        return orders.map { (name, order) ->
            var w = world
            val replies = order.map { who -> val o = kernel.commit(w, (if (who == "A") a else b).cmd); w = o.world; who to (if (o.applied) "applied" else "refused") }
            val sameReplies = replies.all { (who, kind) -> (if (who == "A") ra else rb).kind() == kind }
            Serial(name, replies, w, sameReplies && ra !is Reply.Crashed && rb !is Reply.Crashed && w.project(exclude) == observed)
        }
    }

    private fun firstReplyMismatch(serials: List<Serial>, ran: Ran2, a: Act, b: Act): String =
        serials.first().replies.first { (who, kind) -> (if (who == "A") ran.ra else ran.rb).kind() != kind }
            .let { (who, kind) -> "${(if (who == "A") a else b).cmd.describe()}: specification $kind, code ${(if (who == "A") ran.ra else ran.rb).kind()}" }

    /** Runs the pair once, parked at the k-th call of A; the result as the report needs it. */
    class Ran2(val ra: Reply, val rb: Reply, val observed: Projection, val mid: Projection?, val giveUps: List<String> = emptyList(), val blocked: Boolean = false)

    fun runPairOnce(snap: Any, now: Int, a: Act, b: Act, k: Int): Ran2 {
        adapter.restore(snap)
        var mid: Projection? = null
        val r = scheduler.interleave(k, { p -> adapter.apply(a.cmd, now, a.variant, p) }, { adapter.apply(b.cmd, now, b.variant, Points.NONE) }, { mid = adapter.observe().project(exclude) })
        if (r.parkedAt == null) throw ReplayError("A made fewer outside calls than in its dry run (it was not parked at its call $k of ${a.cmd.describe()}): the code is nondeterministic, so the replay cannot say anything")
        val ra = reply(r.a); val rb = reply(r.b)
        return Ran2(judged(a, ra), judged(b, rb), adapter.observe().project(exclude), if (r.blocked) null else mid, listOfNotNull(giveUp(a, ra), giveUp(b, rb)), r.blocked)
    }

    /** The env event whose writer gave up and check.cue declares it may (`aborts`); null for any other reply. */
    private fun giveUp(act: Act, reply: Reply): String? {
        val event = eventOf(act) ?: return null
        return if (reply is Reply.Aborted && event in aborts) event else null
    }

    /** A row that sat in a `stays` state while A was parked (after B) and is in another at the end: "<property>: <ref> left <state> for <state>". */
    fun stayBroken(mid: Projection, end: Projection): String? {
        for (p in program.properties.filterIsInstance<PropDef.Stays>()) for ((ref, row) in mid.rows) {
            if (ref.machine != p.machine || row.state !in p.states) continue
            val after = end.rows[ref]?.state ?: "(absent)"
            if (after != row.state) return "${p.name}: $ref left ${row.state} for $after"
        }
        return null
    }

    private fun runPair(world: World, snap: Any, prefix: List<Act>, a: Act, b: Act, k: Int, label: String, reaction: String? = null): Failure? {
        val ran = try { runPairOnce(snap, world.now.toInt(), a, b, k) } catch (h: SchedulerHang) {
            return InterFailure(PairKind.HANG, prefix, a, b, k, label, h.message ?: "hang", reaction = reaction)
        } catch (e: KeptRunning) {
            throw ReplayError("the code kept running after it was cancelled (A: ${a.cmd.describe()}; B: ${b.cmd.describe()}): it wrote, or could write, after the run was given up, so nothing more is run on it")
        }
        for (e in ran.giveUps) stats.giveUps.merge(e, 1L, Long::plus)
        val all = serials(world, a, b, ran.ra, ran.rb, ran.observed, causal = reaction != null || ran.blocked)
        val conforming = all.firstOrNull { it.conforms }
        val worldIsSerial = ran.ra !is Reply.Crashed && ran.rb !is Reply.Crashed && all.any { it.world.project(exclude) == ran.observed }
        if ((conforming != null || worldIsSerial) && ran.mid != null) {
            stayBroken(ran.mid, ran.observed)?.let { text ->
                val f = InterFailure(PairKind.STAYS, prefix, a, b, k, label, text, reaction = reaction, blocked = ran.blocked)
                if (!this.all) return f
                if (firstWorldFailure == null) firstWorldFailure = f
                distinct.merge(text, 1, Int::plus)
                return null
            }
        }
        if (conforming == null) {
            // A world that is some serial order's with a reply that is not (two commands both claim the write) is the weaker
            // difference: the first one is kept and the search goes on for a world no serial order explains.
            if (worldIsSerial) {
                if (repliesOnly == null) repliesOnly = InterFailure(PairKind.REPLIES_ONLY, prefix, a, b, k, label, reaction = reaction, blocked = ran.blocked)
                if (this.all) distinct.merge("reply to ${firstReplyMismatch(all, ran, a, b)}", 1, Int::plus)
                return null
            }
            val f = InterFailure(PairKind.NO_SERIAL_ORDER, prefix, a, b, k, label, reaction = reaction, blocked = ran.blocked)
            if (!this.all) return f
            if (firstWorldFailure == null) firstWorldFailure = f
            distinct.merge(all.map { ReplayReport.difference(it.world.project(exclude), ran.observed).firstOrNull() }.first()
                ?: listOfNotNull(ran.ra.takeIf { it is Reply.Crashed }?.let { "A crashed: ${it.show()}" }, ran.rb.takeIf { it is Reply.Crashed }?.let { "B crashed: ${it.show()}" }).first(), 1, Int::plus)
            return null
        }
        val failure = bfs(conforming.world, adapter.snapshot(), adapter.fingerprint(), bounds.suffix, emptyList(), suffixSeen, true) as SeqFailure? ?: return null
        return InterFailure(PairKind.SUFFIX, prefix, a, b, k, label, conforming.name, failure.path, reaction, ran.blocked)
    }

    /** The replies of the code and the specification along a path, for reports: the code is reset and run again. */
    class Trace(val steps: List<Act>, val world: World, val codeReplies: List<Reply>, val specOutcomes: List<Outcome>, val worldsBefore: List<World>, val observed: Projection, val expected: Projection)

    fun trace(steps: List<Act>, from: World = kernel.initialWorld(), codeFrom: Any? = null): Trace {
        if (codeFrom == null) adapter.reset() else adapter.restore(codeFrom)
        var w = from
        val replies = ArrayList<Reply>(); val outs = ArrayList<Outcome>(); val befores = ArrayList<World>()
        for (s in steps) {
            befores += w
            replies += adapter.apply(s.cmd, w.now.toInt(), s.variant, Points.NONE)
            val o = kernel.commit(w, s.cmd); outs += o; w = o.world
        }
        return Trace(steps, w, replies, outs, befores, adapter.observe().project(exclude), w.project(exclude))
    }

    val excludes get() = exclude
    val boundsUsed get() = bounds
    val adapterName get() = adapter.name
    val programUsed get() = program
    fun adapterSnapshot() = adapter.snapshot()
    fun adapterReset() = adapter.reset()
    fun adapterRestore(s: Any) = adapter.restore(s)
}
