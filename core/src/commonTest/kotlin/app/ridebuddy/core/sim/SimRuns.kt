package app.ridebuddy.core.sim

/**
 * Memoised simulated rides shared by the scenario test classes (a twisty ride takes 1–2 s to simulate and process;
 * several test classes assert different aspects of the same rides). Runs are deterministic, so caching changes
 * nothing but the run time.
 */
object SimRuns {
    private val cache = HashMap<String, SimRun>()

    fun twisty(placement: SimPlacement, seed: Long, corners: Int = 30): SimRun =
        cache.getOrPut("twisty/$placement/$seed/$corners") {
            SimHarness.run(Scenarios.twisty(seed, corners), SimOptions(placement = placement), seed, livePollHz = 10.0)
        }

    fun steadyTurn(placement: SimPlacement, seed: Long): SimRun =
        cache.getOrPut("turn/$placement/$seed") {
            SimHarness.run(Scenarios.steadyTurn(15.0, 40.0, 60.0), SimOptions(placement = placement), seed, livePollHz = 10.0)
        }
}
