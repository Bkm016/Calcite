package calcite.probe.api;

/**
 * Overrides the client's frame-to-frame time progression on the render thread (e.g. for fixed-timestep capture).
 *
 * <p>Only affects the client's render thread ({@code DeltaTracker$Timer}/{@code Timer}, {@code Util.getNanos()},
 * {@code Blaze3D.getTime()}); integrated server and networking threads continue using the real system clock.</p>
 */
public interface ClockHook {

    /**
     * Returns the virtual elapsed time in seconds for the current frame, or {@code <= 0} / {@code NaN} to let the
     * game use its real wall clock.
     *
     * @param realTimeMillis the wall-clock timestamp passed by Minecraft's game loop
     * @param advanceGameTime whether Minecraft requested game-time progression for this frame
     * @return virtual frame delta in seconds (e.g. {@code 1.0 / 60.0}), or {@code <= 0} to pass through
     */
    double deltaSeconds(long realTimeMillis, boolean advanceGameTime);
}
