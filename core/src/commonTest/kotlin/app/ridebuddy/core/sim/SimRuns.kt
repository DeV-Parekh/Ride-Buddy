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

    /**
     * One 60 s steady turn between two 20 s straights. The mount is declared, as the app's placement setting does: since
     * core 0.3.2 a mount is recognised from rigidity on straights only (≥ 60 s of evidence), which this ride is too short
     * to give, and engine vibration no longer votes (docs/research/field-test-1.md).
     */
    fun steadyTurn(placement: SimPlacement, seed: Long): SimRun =
        cache.getOrPut("turn/$placement/$seed") {
            SimHarness.run(
                Scenarios.steadyTurn(15.0, 40.0, 60.0), SimOptions(placement = placement), seed, livePollHz = 10.0,
                declaredPlacement = if (placement == SimPlacement.MOUNTED) app.ridebuddy.core.model.Placement.MOUNTED else null,
            )
        }
}
