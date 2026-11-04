package app.ridebuddy.core.rbr

import app.ridebuddy.core.model.BikeGeometry
import app.ridebuddy.core.model.LeanClass
import app.ridebuddy.core.model.Placement
import java.io.File
import kotlin.math.PI
import kotlin.test.Test

/**
 * Field-ride diagnostics (a development tool, not an assertion suite): replays a recorded ride and prints the placement
 * detector's window features, the placement timeline, the lean / acceleration maxima and every corner. Prints no
 * positions or clock times, so its output may be quoted in docs/research/field-test-*.md.
 *
 * Run with: RB_FIELD_DIR=<folder with segments/ or *.rbr> [RB_FIELD_DECLARED=BODY] [RB_FIELD_BIKE=80,80,COMMUTER]
 *           ./gradlew jvmTest --tests '*FieldRideProbe*' -i
 */
class FieldRideProbe {
    @Test
    fun probe() {
        val dir = System.getenv("RB_FIELD_DIR")?.let(::File) ?: return
        val segDir = File(dir, "segments").takeIf { it.isDirectory } ?: dir
        val files = ReplayRunner.segmentFiles(segDir)
        val header = ReplayRunner.readHeader(files.first())
        val declared = System.getenv("RB_FIELD_DECLARED")?.takeIf { it.isNotBlank() }?.let { Placement.valueOf(it) }
        val bike = System.getenv("RB_FIELD_BIKE")?.split(",")?.let { BikeGeometry(it[0].toDouble(), it[1].toDouble(), LeanClass.valueOf(it[2])) }
        val config = RbrReplay.configFor(header).copy(declaredPlacement = declared, bike = bike)
        val restored = ReplayRunner.restore(files, config)
        val pipeline = restored.processor.pipelineForTest
        val det = pipeline.placementDetector
        println("== windows (riding s, hfRms m/s², rot rad/s, spread °, vote, placement after)")
        for (w in det.windowLog) {
            val f = w.features
            println(
                "W %6.0f hf=%.2f rot=%s spread=%s vote=%s -> %s".format(
                    w.ridingS, f.hfRmsMps2, f.residualRotationRadps?.let { "%.3f".format(it) } ?: "-",
                    f.downSpreadRad?.let { "%.2f".format(it * 180 / PI) } ?: "-", w.vote, w.placementAfter,
                ),
            )
        }
        val cd = pipeline.changeDetector
        println("== change detector: rotation=${cd.rotationChanges} orientation=${cd.orientationChanges} detected=${pipeline.placementChangesDetected} whileRiding=${pipeline.placementChanges} lastOrientationDeg=${cd.lastOrientationChangeRad * 180 / PI}")
        val tr = pipeline.trace
        val t0 = tr.tNs[0]
        var last = -1
        for (i in 0 until tr.size) if (tr.placement[i] != last) {
            last = tr.placement[i]
            println("placement @%.1f s -> %s".format((tr.tNs[i] - t0) / 1e9, Placement.entries[last]))
        }
        System.getenv("RB_FIELD_DOWN")?.split(",")?.map { it.toDouble() }?.let { (from, to) ->
            for (i in 0 until tr.size step 10) {
                val t = (tr.tNs[i] - t0) / 1e9
                if (t < from || t > to) continue
                println(
                    "   tD %.1f down=(%.3f, %.3f, %.3f) moving=%s still=%s".format(
                        t, tr.downX[i], tr.downY[i], tr.downZ[i], tr.has(i, app.ridebuddy.core.analysis.TickFlags.MOVING),
                        tr.has(i, app.ridebuddy.core.analysis.TickFlags.STILL),
                    ),
                )
            }
        }
        val r = restored.finish()
        val s = r.summary
        println("== summary placement=${s.placement} distance=${s.distanceM} maxSpeed=${s.speed.maxMps}")
        println("lean method=${s.lean.method} L=${s.lean.maxLeftRad} R=${s.lean.maxRightRad} p95 L=${s.lean.p95LeftRad} R=${s.lean.p95RightRad}")
        println("bike ${s.lean.bike}")
        println("accel ${s.accel}")
        println("notes ${s.dataQuality.notes} overall=${s.dataQuality.overallConfidence}")
        for (c in r.corners) {
            println(
                "C${c.index} @%.1f ${c.direction} dpsi=%.0f° dur=%.1f vmin=%.2f vapex=%.2f R=%s lean=%s bike=%s apexLean=%s conf=%s".format(
                    c.apex.offsetS, c.headingChangeRad * 180 / PI, c.durationS, c.minSpeedMps.value, c.apex.speedMps.value, c.apex.radiusM,
                    c.maxLeanRad, c.maxBikeLeanRad, c.apex.leanRad, c.confidence,
                ),
            )
            if (System.getenv("RB_FIELD_TICKS") == null) continue
            val ser = restored.processor.analysisSeries ?: continue
            val start = pipeline.startNs ?: continue
            fun idx(off: Double): Int = ser.tNs.indexOfFirst { (it - start) / 1e9 >= off }.coerceAtLeast(0)
            val step = (0.25 * 20).toInt()
            for (i in idx(c.entry.offsetS - 1.0)..idx(c.exit.offsetS + 1.0) step step) {
                val fl = tr.flags[i]
                println(
                    "   t%+5.1f v=%.2f yaw=%+.3f aLat=%+.2f lean=%+5.1f° sd=%4.1f° conf=%s%s%s".format(
                        (ser.tNs[i] - start) / 1e9 - c.apex.offsetS, ser.speed[i], ser.yawRate[i], ser.latAccel[i],
                        ser.lean[i] * 180 / PI, ser.leanSd[i] * 180 / PI, ser.leanConfidence[i],
                        if (fl and app.ridebuddy.core.analysis.TickFlags.BODY_YAW != 0) " BODYYAW" else "",
                        if (fl and app.ridebuddy.core.analysis.TickFlags.PLACEMENT_UNSETTLED != 0) " UNSETTLED" else "",
                    ),
                )
            }
        }
    }
}
