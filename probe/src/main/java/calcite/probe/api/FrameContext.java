package calcite.probe.api;

/**
 * Snapshot of render-frame metadata delivered to {@link FrameHook} callbacks on the render thread.
 */
public interface FrameContext {

    /** Monotonic 1-based index of rendered frames observed by the probe. */
    long frameIndex();

    /** True when the world/frame was actually rendered (not skipped by {@code noRender} or {@code renderLevel=false}). */
    boolean rendered();

    /** Physical framebuffer width in pixels (Retina-scaled on macOS HiDPI displays). */
    int framebufferWidth();

    /** Physical framebuffer height in pixels (Retina-scaled on macOS HiDPI displays). */
    int framebufferHeight();

    /** Logical window width in screen coordinates (equals {@link #framebufferWidth()} on 1x displays). */
    int windowWidth();

    /** Logical window height in screen coordinates (equals {@link #framebufferHeight()} on 1x displays). */
    int windowHeight();

    /** Effective display scale factor ({@code framebufferWidth / windowWidth}, e.g. 2.0 on Retina). */
    double scaleFactor();

    /** Active virtual clock timestamp in nanoseconds when a {@link ClockHook} is driving time, or {@code -1} in real-time mode. */
    long virtualTimeNanos();
}
