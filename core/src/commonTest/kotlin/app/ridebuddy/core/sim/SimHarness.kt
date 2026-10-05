package app.ridebuddy.core.sim

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.RideResult
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample

/** A simulated ride processed end to end. */
class SimRun(val result: RideResult, val truth: SimTruth, val live: List<LiveMetrics>, val processor: RideProcessor)

/** Runs simulated rides through [RideProcessor] exactly as the engine would (arrival order, live polling). */
object SimHarness {
    fun run(
        route: Route,
        options: SimOptions,
        seed: Long,
        livePollHz: Double = 0.0,
        declaredPlacement: Placement? = null,
        configure: (RideConfig) -> RideConfig = { it },
        transform: ((Any) -> Any?)? = null,
        onStart: (RideProcessor) -> Unit = {},
    ): SimRun {
        val config = configure(
            RideConfig(
                rideId = "01928f3e-7c1a-7b4e-9a2d-${seed.toString(16).padStart(12, '0').takeLast(12)}",
                bootToUtcOffsetNs = options.bootToUtcNs,
                declaredPlacement = declaredPlacement,
                accelMaxRangeMps2 = options.accelRangeG * 9.80665,
            ),
        )
        val processor = RideProcessor(config)
        onStart(processor)
        val live = ArrayList<LiveMetrics>()
        val polling = livePollHz > 0
        val pollNs = if (polling) (1e9 / livePollHz).toLong() else 0L
        var nextPoll = options.t0Ns + pollNs
        val sim = RideSimulator(route, options, seed)
        val sink = object : SimSink {
            override fun onAccel(s: AccelSample) = feed(s)
            override fun onGyro(s: GyroSample) = feed(s)
            override fun onGnss(f: GnssFix) = feed(f)
            override fun onBaro(s: BaroSample) = feed(s)

            private fun feed(sample: Any) {
                val s = transform?.invoke(sample) ?: if (transform == null) sample else return
                when (s) {
                    is AccelSample -> processor.onAccel(s)
                    is GyroSample -> processor.onGyro(s)
                    is GnssFix -> processor.onGnss(s)
                    is BaroSample -> processor.onBaro(s)
                }
            }

            override fun onClock(nowNs: Long) {
                if (polling && nowNs >= nextPoll) {
                    live.add(processor.liveMetrics())
                    nextPoll += pollNs
                }
            }
        }
        val truth = sim.run(sink)
        val result = processor.finish(truth.endNs)
        return SimRun(result, truth, live, processor)
    }
}

/** Reusable ride programs. */
object Scenarios {
    /** Start stationary, warm up, accelerate to cruise. */
    fun RouteBuilder.pullAway(cruise: Double = 15.0): RouteBuilder = stop(8.0).speedTo(cruise, 2.0, 0.6).straight(10.0)

    /** Long constant-radius turn (the coordinated-turn trap test, research pitfall 1). */
    fun steadyTurn(speed: Double, leanDeg: Double, durationS: Double, right: Boolean = true): Route {
        val radius = speed * speed / (9.80665 * kotlin.math.tan(leanDeg * kotlin.math.PI / 180))
        val angle = durationS * speed / radius * 180 / kotlin.math.PI
        return RouteBuilder().pullAway(speed).straight(20.0).corner(radius, angle, right, 2.0).straight(20.0)
            .speedTo(0.0, 2.5, 0.5).stop(5.0).build()
    }

    /**
     * Twisty road: a deterministic mix of corners (radius 18–140 m, 35–150°), straights, braking before turn-in,
     * trail braking, mid-corner braking, S-bends and lane changes.
     *
     * [mirror] flips every turn direction (same speeds, radii and timing). From corner index [degradeFrom] on, the
     * rider gets abrupt (shorter brake/throttle ramps and roll-in transitions) and inconsistent (entry speeds vary
     * ±15 %): the signature the fatigue analysis looks for. The random draws do not depend on these options, so the
     * routes are otherwise identical.
     */
    fun twisty(seed: Long, corners: Int, mirror: Boolean = false, degradeFrom: Int = Int.MAX_VALUE): Route {
        val r = app.ridebuddy.core.math.DeterministicRandom(seed xor 0x5eed)
        val b = RouteBuilder().pullAway(14.0)
        repeat(corners) { i ->
            val radius = listOf(18.0, 25.0, 40.0, 60.0, 90.0, 140.0)[r.nextInt(6)]
            val maxLat = r.uniform(2.5, 5.0)
            val jitter = r.uniform(0.85, 1.15)
            val rough = i >= degradeFrom
            val target = (kotlin.math.sqrt(maxLat * radius) * if (rough) jitter else 1.0).coerceIn(6.0, 24.0)
            val angle = r.uniform(35.0, 150.0)
            val right = (r.nextDouble() < 0.5) != mirror
            val ramp = if (rough) 0.2 else 0.6
            val brakeRamp = if (rough) 0.15 else 0.5
            val tr = if (rough) 0.5 else 1.0
            when (i % 5) {
                0 -> {
                    b.speedTo(target + r.uniform(2.0, 5.0), 1.5, ramp).straight(r.uniform(3.0, 6.0))
                    b.speedTo(target, r.uniform(2.0, 4.0), brakeRamp).straight(r.uniform(1.0, 2.5))
                    b.corner(radius, angle, right, r.uniform(0.8, 1.5) * tr, app.ridebuddy.core.model.BrakingPattern.BEFORE_TURN_IN)
                }
                1 -> {
                    b.speedTo(target + r.uniform(3.0, 5.0), 1.5, ramp).straight(r.uniform(3.0, 5.0))
                    b.trailBrakeCorner(radius, angle, right, target, r.uniform(2.5, 4.0), transitionS = 1.2 * tr, rampS = if (rough) 0.15 else 0.4)
                }
                2 -> {
                    b.speedTo(target, 1.5, ramp).straight(r.uniform(6.0, 9.0))
                    b.corner(radius, angle, right, r.uniform(0.8, 1.5) * tr, app.ridebuddy.core.model.BrakingPattern.NONE)
                }
                3 -> {
                    b.speedTo(target + 2.0, 1.5, ramp).straight(r.uniform(6.0, 9.0))
                    b.midCornerBrakeCorner(radius, maxOf(angle, 80.0), right, 2.0, 2.5, transitionS = tr, rampS = if (rough) 0.15 else 0.4)
                }
                else -> {
                    b.speedTo(target, 1.5, ramp).straight(r.uniform(6.0, 9.0))
                    b.corner(radius, angle, right, tr, app.ridebuddy.core.model.BrakingPattern.NONE)
                    b.straight(0.6).corner(radius, angle, !right, tr, null) // S-bend
                }
            }
            b.straight(r.uniform(2.0, 5.0))
            if (i % 7 == 3) b.laneChange(3.5, 3.0).straight(3.0)
        }
        return b.straight(5.0).speedTo(0.0, 2.5, 0.5).stop(6.0).build()
    }
}
