# Ride Buddy engine: core payload classes are serialised by kotlinx-serialization (generated serializers are reached
# reflectively through companion objects). Release builds do not minify today; these rules keep it safe if R8 is enabled.
-keep class app.ridebuddy.core.** { *; }
-keep class app.ridebuddy.engine.** { *; }
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.**
