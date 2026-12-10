package standin.signup

import java.time.Instant
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals

// Two checks of one contact saved at the same logical hour: which is "most recent" is the database's choice (both are valid).
class TieBreakTest {
    private fun saved(tie: ((UUID) -> Int)?): UUID? {
        val repo = InMemoryContactCheckRepository(hour = { 0 }, tieBreakByRequestKey = tie)
        // request keys: the low bits of the id; saved in the order 2, then 1
        for (k in listOf(2L, 1L)) {
            val id = UUID(0, k)
            repo.save(ContactCheck(UUID(1, k), id, "7", ContactCheckStatus.COMPLETED, ContactCheckWhy.VERIFICATION, null, null, Instant.EPOCH))
        }
        return repo.findLatestByContactAndStatusSince("7", ContactCheckStatus.COMPLETED, Instant.EPOCH)?.signupId
    }

    @Test fun byDefaultTheLatestSaveWins() = assertEquals(UUID(0, 1), saved(null))

    @Test fun orTheHighestRequestKeyWins() = assertEquals(UUID(0, 2), saved { it.leastSignificantBits.toInt() })
}
