package calcite.probe.boot;

/**
 * Bootstrap-classloader trampoline invoked by bytecode injected into Minecraft and LWJGL classes.
 *
 * <p>Loaded into the bootstrap class loader via {@code Instrumentation.appendToBootstrapClassLoaderSearch} so that
 * isolated mod-loader class loaders (Fabric Knot, Forge/NeoForge ModuleClassLoader) can always resolve it without
 * module exports or class-loader splits. Uses only JDK bootstrap types so it never pulls probe classes onto the
 * bootstrap class loader.</p>
 */
public final class HookBridge {

    /**
     * Handler slots installed by the probe on the application class loader:
     * <ul>
     *   <li>{@code [0]}: {@code java.util.function.BiConsumer<Object, Boolean>} — {@code onFrameStart(mc, renderLevel)}</li>
     *   <li>{@code [1]}: {@code java.util.function.Consumer<Object>} — {@code onFrameEnd(window)}</li>
     *   <li>{@code [2]}: {@code java.util.function.ToIntFunction<Object[]>} — {@code onAdvanceTime(timer, realMs, advanceGame)}</li>
     *   <li>{@code [3]}: {@code Runnable} — {@code beforeGlfwCreateWindow()}</li>
     *   <li>{@code [4]}: {@code java.util.function.DoubleUnaryOperator} — {@code beforeGlfwWait(seconds)}</li>
     * </ul>
     */
    private static volatile Object[] handlers;

    // Fast-path volatile fields for Util.getNanos() and Blaze3D.getTime() (called thousands of times per second
    // across render, server and worker threads). Zero allocation and trivially inlined by HotSpot.
    private static volatile boolean virtualClockActive;
    private static volatile Thread renderThread;
    private static volatile long virtualNanos = -1L;
    private static volatile double virtualSeconds = -1.0;

    private HookBridge() {
    }

    public static void install(Object[] h) {
        handlers = h;
    }

    public static void setVirtualClock(Thread thread, long nanos, double seconds) {
        renderThread = thread;
        virtualNanos = nanos;
        virtualSeconds = seconds;
        virtualClockActive = true;
    }

    public static void clearVirtualClock() {
        virtualClockActive = false;
        virtualNanos = -1L;
        virtualSeconds = -1.0;
    }

    public static boolean isVirtualClockActive() {
        return virtualClockActive;
    }

    public static long activeVirtualNanos() {
        return virtualClockActive ? virtualNanos : -1L;
    }

    @SuppressWarnings("unchecked")
    public static void onFrameStart(Object mc, boolean renderLevel) {
        Object[] h = handlers;
        if (h == null || h.length < 1 || h[0] == null) {
            return;
        }
        try {
            ((java.util.function.BiConsumer<Object, Boolean>) h[0]).accept(mc, Boolean.valueOf(renderLevel));
        } catch (Throwable t) {
            t.printStackTrace();
        }
    }

    @SuppressWarnings("unchecked")
    public static void onFrameEnd(Object window) {
        Object[] h = handlers;
        if (h == null || h.length < 2 || h[1] == null) {
            return;
        }
        try {
            ((java.util.function.Consumer<Object>) h[1]).accept(window);
        } catch (Throwable t) {
            t.printStackTrace();
        }
    }

    @SuppressWarnings("unchecked")
    public static int onAdvanceTime(Object timer, long realTimeMillis, boolean advanceGameTime) {
        Object[] h = handlers;
        if (h == null || h.length < 3 || h[2] == null) {
            return -1;
        }
        try {
            return ((java.util.function.ToIntFunction<Object[]>) h[2])
                    .applyAsInt(new Object[]{timer, Long.valueOf(realTimeMillis), Boolean.valueOf(advanceGameTime)});
        } catch (Throwable t) {
            t.printStackTrace();
            return -1;
        }
    }

    public static long virtualTimeNanos() {
        if (!virtualClockActive || Thread.currentThread() != renderThread) {
            return -1L;
        }
        return virtualNanos;
    }

    public static double virtualTimeSeconds() {
        if (!virtualClockActive || Thread.currentThread() != renderThread) {
            return -1.0;
        }
        return virtualSeconds;
    }

    public static double beforeGlfwWait(double seconds) {
        Object[] h = handlers;
        if (h == null || h.length < 5 || h[4] == null) {
            return seconds;
        }
        try {
            return ((java.util.function.DoubleUnaryOperator) h[4]).applyAsDouble(seconds);
        } catch (Throwable t) {
            t.printStackTrace();
            return seconds;
        }
    }

    public static void beforeGlfwCreateWindow() {
        Object[] h = handlers;
        if (h == null || h.length < 4 || h[3] == null) {
            return;
        }
        try {
            ((Runnable) h[3]).run();
        } catch (Throwable t) {
            t.printStackTrace();
        }
    }
}
