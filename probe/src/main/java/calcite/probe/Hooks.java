package calcite.probe;

import java.io.File;
import java.io.IOException;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.security.ProtectionDomain;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.ToIntFunction;

import calcite.probe.api.ClockHook;
import calcite.probe.api.FrameContext;
import calcite.probe.api.FrameHook;
import calcite.probe.boot.HookBridge;

/**
 * Render-loop hooks, client clock override, and GLFW window-hint interception.
 *
 * <p>Registered in {@code Probe.premain} before game classes load so the bytecode transformer patches
 * {@code Minecraft.runTick}, {@code Window.updateDisplay}, {@code DeltaTracker$Timer}/{@code Timer.advanceTime},
 * {@code Util.getNanos}, {@code Blaze3D.getTime} and {@code GLFW.nglfwCreateWindow}. Exposes {@link #onFrame},
 * {@link #onFrameStart} and {@link #hookClock} to both built-in modules and extension jars.</p>
 */
final class Hooks {

    private static final String BRIDGE_INTERNAL = "calcite/probe/boot/HookBridge";

    // GLFW 3 window hint constants (LWJGL org.lwjgl.glfw.GLFW).
    private static final int GLFW_TRUE = 1;
    private static final int GLFW_FALSE = 0;
    private static final int GLFW_FOCUSED = 131073;
    private static final int GLFW_VISIBLE = 131076;
    private static final int GLFW_AUTO_ICONIFY = 131078;
    private static final int GLFW_FOCUS_ON_SHOW = 131084;

    private final String windowMode;
    private final List<FrameHook> startHooks = new CopyOnWriteArrayList<FrameHook>();
    private final List<FrameHook> endHooks = new CopyOnWriteArrayList<FrameHook>();
    private final Object clockLock = new Object();
    private final List<ClockEntry> clockStack = new ArrayList<ClockEntry>();
    private volatile ClockEntry topClockEntry;
    private volatile int clockGeneration;
    private final List<FrameWaiter> waiters = new CopyOnWriteArrayList<FrameWaiter>();
    private final Set<String> windowClassNames = Collections.synchronizedSet(new HashSet<String>());
    private final AtomicBoolean fallbackWindowHintApplied = new AtomicBoolean();

    private volatile Game game;
    private volatile Ref ref;
    private volatile boolean installed;
    private volatile boolean frameHookActive;
    private volatile boolean clockHookActive;
    private volatile Controls idleControls;

    // Render-thread-only state.
    private long frameIndex;
    private boolean lastFrameRendered;
    private boolean skippedIdleFrame;
    private boolean clockInitialized;
    private boolean needsReanchor;
    private int seenClockGeneration;
    private long clockOriginNanos;
    private double elapsedNanos;
    private double virtualSecondsDouble;
    private double tickResidualDouble;
    private volatile Object lastTimer;

    // Cached reflection handles for timer & mouse re-anchoring (populated lazily on render thread).
    private Class<?> cachedTimerClass;
    private Field fDeltaTicks;
    private Field fDeltaTickResidual;
    private Field fRealtimeDeltaTicks;
    private Field fLastMs;
    private Field fLastUiMs;
    private Field fMsPerTick;
    private Field fTargetMsptProvider;
    private Method mApplyMspt;
    private boolean legacyTimer;

    Hooks(String windowMode) {
        this.windowMode = windowMode == null ? "default" : windowMode;
    }

    /** Wires {@link HookBridge} callbacks and registers the {@link ClassFileTransformer}. */
    void install(Instrumentation inst, List<Mappings> candidateMappings, boolean headless) {
        if (inst == null) {
            return;
        }
        wireBridge();
        windowClassNames.clear();
        for (Mappings m : candidateMappings) {
            String runtimeWin = m.runtimeClass("com.mojang.blaze3d.platform.Window");
            if (runtimeWin != null && !runtimeWin.isEmpty()) {
                windowClassNames.add(runtimeWin);
            }
        }
        final Map<String, List<BytecodePatcher.PatchSpec>> plan = buildPatchPlan(candidateMappings, headless);
        inst.addTransformer(new ClassFileTransformer() {
            @Override
            public byte[] transform(ClassLoader loader, String className, Class<?> classBeingRedefined,
                                    ProtectionDomain protectionDomain, byte[] classfileBuffer) {
                if (className == null) {
                    return null;
                }
                List<BytecodePatcher.PatchSpec> specs = plan.get(className);
                if (specs == null) {
                    return null;
                }
                try {
                    byte[] patched = BytecodePatcher.patch(classfileBuffer, specs);
                    if (patched != null) {
                        for (BytecodePatcher.PatchSpec s : specs) {
                            if ("onFrameEnd".equals(s.bridgeMethod)) {
                                frameHookActive = true;
                            } else if ("onAdvanceTime".equals(s.bridgeMethod)) {
                                clockHookActive = true;
                            }
                        }
                    }
                    return patched;
                } catch (Throwable t) {
                    System.err.println("[calcite-probe] bytecode patch failed for " + className + ": " + t);
                    t.printStackTrace();
                    return null;
                }
            }
        }, false);
        installed = true;
    }

    /** Installs handlers on {@link HookBridge}. Separate from {@link #install} so unit tests can wire directly. */
    void wireBridge() {
        Object[] handlers = new Object[]{
                (BiConsumer<Object, Boolean>) this::handleFrameStart,
                (Consumer<Object>) this::handleFrameEnd,
                (ToIntFunction<Object[]>) this::handleAdvanceTime,
                (Runnable) this::handleBeforeGlfwCreateWindow,
                (java.util.function.DoubleUnaryOperator) seconds -> {
                    Game g = game;
                    return g == null ? seconds : g.waitForReads(seconds);
                },
        };
        HookBridge.install(handlers);
    }

    void attachGame(Game g, Ref r) {
        this.game = g;
        this.ref = r;
    }

    boolean isInstalled() {
        return installed;
    }

    boolean isFrameHookActive() {
        return frameHookActive;
    }

    boolean isClockHookActive() {
        return clockHookActive;
    }

    long frameIndex() {
        return frameIndex;
    }

    boolean isLastFrameRendered() {
        return lastFrameRendered;
    }

    // ---------------------------------------------------------------- public registration API

    AutoCloseable onFrameStart(final FrameHook hook) {
        if (hook == null) {
            throw new IllegalArgumentException("FrameHook must not be null");
        }
        startHooks.add(hook);
        return () -> startHooks.remove(hook);
    }

    AutoCloseable onFrame(final FrameHook hook) {
        if (hook == null) {
            throw new IllegalArgumentException("FrameHook must not be null");
        }
        endHooks.add(hook);
        return () -> endHooks.remove(hook);
    }

    AutoCloseable hookClock(final ClockHook hook) {
        if (hook == null) {
            throw new IllegalArgumentException("ClockHook must not be null");
        }
        final ClockEntry entry = new ClockEntry(hook);
        synchronized (clockLock) {
            clockStack.add(entry);
            topClockEntry = entry;
            clockGeneration++;
        }
        return () -> {
            if (!entry.closed.compareAndSet(false, true)) {
                return;
            }
            synchronized (clockLock) {
                clockStack.remove(entry);
                ClockEntry nextTop = clockStack.isEmpty() ? null : clockStack.get(clockStack.size() - 1);
                topClockEntry = nextTop;
                clockGeneration++;
                if (nextTop == null) {
                    HookBridge.clearVirtualClock();
                }
            }
        };
    }

    /** Blocks until {@code count} rendered frames complete (useful for fixed-timestep storyboards). */
    long waitRenderedFrames(int count, long timeoutMs) throws Exception {
        if (count <= 0) {
            return frameIndex;
        }
        if (!frameHookActive) {
            throw new ProbeException("unsupported", "Render frame hook is not active");
        }
        FrameWaiter waiter = new FrameWaiter(count);
        waiters.add(waiter);
        try {
            if (!waiter.latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
                throw new ProbeException("timeout", "Timed out waiting for " + count + " rendered frames");
            }
            return waiter.completedAtFrame;
        } finally {
            waiters.remove(waiter);
        }
    }

    // ---------------------------------------------------------------- trampoline handlers (render thread)

    void enableHeadlessIdle(Controls controls) {
        Class<?> mc = game.requireMinecraft().getClass();
        // Unknown overlay/screen layouts must keep drawing: loading screens advance inside render().
        if (game.headless() && ref.field(mc, "overlay") != null && ref.field(mc, "screen") != null) {
            idleControls = controls;
        }
    }

    /** Only undo noRender when this hook set it. Observers and waiters need real rendered frames. */
    private boolean idleFrame(Game g, Object mc, Controls controls, boolean noRender, boolean renderLevel) {
        if (noRender && !skippedIdleFrame) {
            return true;
        }
        boolean skip = renderLevel && startHooks.isEmpty() && endHooks.isEmpty() && waiters.isEmpty()
                && topClockEntry == null && !controls.active() && g.idleForRendering()
                && g.optGet(mc, "level") != null && g.optGet(mc, "player") != null
                && g.optGet(mc, "overlay") == null && g.screen(mc) == null;
        if (skip != noRender) {
            try {
                ref.setIfPresent(mc, "noRender", skip);
            } catch (ReflectiveOperationException e) {
                return noRender;
            }
        }
        skippedIdleFrame = skip;
        return skip;
    }

    void handleFrameStart(Object mc, Boolean renderLevelObj) {
        boolean renderLevel = Boolean.TRUE.equals(renderLevelObj);
        boolean noRender = false;
        Game g = game;
        if (g != null && mc != null) {
            Object nr = g.optGet(mc, "noRender");
            if (nr instanceof Boolean) {
                noRender = (Boolean) nr;
                Controls controls = idleControls;
                if (controls != null) {
                    noRender = idleFrame(g, mc, controls, noRender, renderLevel);
                }
            }
        }
        lastFrameRendered = renderLevel && !noRender;
        if (startHooks.isEmpty()) {
            return;
        }
        FrameContext ctx = snapshotContext(mc, null, frameIndex + 1, lastFrameRendered);
        for (FrameHook hook : startHooks) {
            try {
                hook.onFrame(ctx);
            } catch (Throwable t) {
                System.err.println("[calcite-probe] onFrameStart hook error: " + t);
            }
        }
    }

    void handleFrameEnd(Object window) {
        long idx = ++frameIndex;
        boolean rendered = lastFrameRendered;
        if (!endHooks.isEmpty()) {
            FrameContext ctx = snapshotContext(game == null ? null : game.minecraft(), window, idx, rendered);
            for (FrameHook hook : endHooks) {
                try {
                    hook.onFrame(ctx);
                } catch (Throwable t) {
                    System.err.println("[calcite-probe] onFrame hook error: " + t);
                }
            }
        }
        // Notify frame waiters AFTER all endHooks (including FramebufferRecorder) have captured this frame.
        if (rendered && !waiters.isEmpty()) {
            for (FrameWaiter w : waiters) {
                w.tick(idx);
            }
        }
    }

    int handleAdvanceTime(Object[] callArgs) {
        Object timer = callArgs[0];
        long paramMs = ((Long) callArgs[1]).longValue();
        boolean advanceGameTime = ((Boolean) callArgs[2]).booleanValue();
        lastTimer = timer;

        boolean wasVirtual = HookBridge.isVirtualClockActive();
        ClockEntry entry = topClockEntry;
        int gen = clockGeneration;
        if (gen != seenClockGeneration) {
            seenClockGeneration = gen;
            if (entry == null && (clockInitialized || needsReanchor || wasVirtual)) {
                return finishAndReanchor(timer);
            }
        }
        if (entry == null) {
            if (needsReanchor || wasVirtual || clockInitialized) {
                return finishAndReanchor(timer);
            }
            return -1;
        }

        try {
            double dtSec = entry.hook.deltaSeconds(paramMs, advanceGameTime);
            if (!(dtSec > 0.0) || Double.isNaN(dtSec) || Double.isInfinite(dtSec)) {
                if (wasVirtual || clockInitialized || needsReanchor) {
                    return finishAndReanchor(timer);
                }
                return -1;
            }

            ensureTimerFields(timer);
            if (!clockInitialized) {
                clockOriginNanos = System.nanoTime();
                elapsedNanos = 0;
                virtualSecondsDouble = readRealBlaze3dSeconds();
                tickResidualDouble = fDeltaTickResidual != null ? fDeltaTickResidual.getFloat(timer) : 0.0;
                clockInitialized = true;
                needsReanchor = true;
            }

            // Keep fractional steps separate from the large nanoTime origin, even after long uptimes.
            elapsedNanos += dtSec * 1_000_000_000.0;
            virtualSecondsDouble += dtSec;
            long vNanos = clockOriginNanos + (long) Math.floor(elapsedNanos);
            long vMillis = vNanos / 1_000_000L;
            HookBridge.setVirtualClock(Thread.currentThread(), vNanos, virtualSecondsDouble);

            float msPerTick = fMsPerTick != null ? fMsPerTick.getFloat(timer) : 50.0f;
            if (msPerTick <= 0.0f) {
                msPerTick = 50.0f;
            }

            if (!legacyTimer) {
                // 1.21+ DeltaTracker$Timer: updates realtimeDeltaTicks/lastUiMs unconditionally, game time only if advanceGameTime.
                if (fRealtimeDeltaTicks != null) {
                    fRealtimeDeltaTicks.setFloat(timer, (float) ((dtSec * 1000.0) / msPerTick));
                }
                if (fLastUiMs != null) {
                    fLastUiMs.setLong(timer, vMillis);
                }
                if (!advanceGameTime) {
                    return 0;
                }
                float effectiveMspt = resolveTargetMspt(timer, msPerTick);
                double gameDeltaTicks = (dtSec * 1000.0) / effectiveMspt;
                tickResidualDouble += gameDeltaTicks;
                int ticks = (int) Math.floor(tickResidualDouble);
                tickResidualDouble -= ticks;
                if (fDeltaTicks != null) {
                    fDeltaTicks.setFloat(timer, (float) gameDeltaTicks);
                }
                if (fDeltaTickResidual != null) {
                    fDeltaTickResidual.setFloat(timer, (float) tickResidualDouble);
                }
                if (fLastMs != null) {
                    fLastMs.setLong(timer, vMillis);
                }
                return ticks;
            } else {
                // 1.16 - 1.20.6 Timer: tickDelta = deltaTicks, partialTick = residual.
                double gameDeltaTicks = (dtSec * 1000.0) / msPerTick;
                tickResidualDouble += gameDeltaTicks;
                int ticks = (int) Math.floor(tickResidualDouble);
                tickResidualDouble -= ticks;
                if (fDeltaTicks != null) {
                    fDeltaTicks.setFloat(timer, (float) gameDeltaTicks);
                }
                if (fDeltaTickResidual != null) {
                    fDeltaTickResidual.setFloat(timer, (float) tickResidualDouble);
                }
                if (fLastMs != null) {
                    fLastMs.setLong(timer, vMillis);
                }
                return ticks;
            }
        } catch (Throwable t) {
            System.err.println("[calcite-probe] clock hook failed, falling back to real clock: " + t);
            if (wasVirtual || clockInitialized || needsReanchor) {
                return finishAndReanchor(timer);
            }
            HookBridge.clearVirtualClock();
            clockInitialized = false;
            return -1;
        }
    }

    /**
     * Clears the virtual clock, re-anchors Timer/MouseHandler to true wall time, and returns {@code 0} for this
     * transition frame so original {@code advanceTime} does not compute a jump from a stale virtual {@code paramMs}.
     */
    private int finishAndReanchor(Object timer) {
        HookBridge.clearVirtualClock();
        long trueRealMs = System.nanoTime() / 1_000_000L;
        reanchorClocks(timer, trueRealMs);
        return 0;
    }

    private void ensureTimerFields(Object timer) {
        Class<?> cls = timer.getClass();
        if (cls == cachedTimerClass) {
            return;
        }
        Ref r = ref;
        if (r == null) {
            return;
        }
        cachedTimerClass = cls;
        fDeltaTickResidual = r.field(cls, "deltaTickResidual");
        if (fDeltaTickResidual != null) {
            // 1.21+ DeltaTracker$Timer
            legacyTimer = false;
            fDeltaTicks = r.field(cls, "deltaTicks");
            fRealtimeDeltaTicks = r.field(cls, "realtimeDeltaTicks");
            fLastMs = r.field(cls, "lastMs");
            fLastUiMs = r.field(cls, "lastUiMs");
            fMsPerTick = r.field(cls, "msPerTick");
            fTargetMsptProvider = r.field(cls, "targetMsptProvider");
            mApplyMspt = null;
        } else {
            // 1.14 - 1.20.6 Timer
            legacyTimer = true;
            fDeltaTickResidual = r.field(cls, "partialTick");
            fDeltaTicks = r.field(cls, "tickDelta");
            fRealtimeDeltaTicks = null;
            fLastMs = r.field(cls, "lastMs");
            fLastUiMs = null;
            fMsPerTick = r.field(cls, "msPerTick");
            fTargetMsptProvider = null;
            mApplyMspt = null;
        }
    }

    private float resolveTargetMspt(Object timer, float msPerTick) {
        if (fTargetMsptProvider == null) {
            return msPerTick;
        }
        try {
            Object provider = fTargetMsptProvider.get(timer);
            if (provider == null) {
                return msPerTick;
            }
            if (mApplyMspt == null) {
                for (Method m : provider.getClass().getMethods()) {
                    Class<?>[] p = m.getParameterTypes();
                    if (p.length == 1 && p[0] == float.class && m.getReturnType() == float.class) {
                        m.setAccessible(true);
                        mApplyMspt = m;
                        break;
                    }
                }
            }
            if (mApplyMspt != null) {
                float v = ((Number) mApplyMspt.invoke(provider, msPerTick)).floatValue();
                if (v > 0.0f) {
                    return v;
                }
            }
        } catch (Throwable ignored) {
            // fall back to default msPerTick
        }
        return msPerTick;
    }

    /** Re-anchors Timer.lastMs/lastUiMs and MouseHandler.lastHandleMovementTime to real wall time when leaving fixed clock. */
    private void reanchorClocks(Object timer, long realMs) {
        needsReanchor = false;
        clockInitialized = false;
        HookBridge.clearVirtualClock();
        try {
            if (timer != null) {
                ensureTimerFields(timer);
                if (fLastMs != null) {
                    fLastMs.setLong(timer, realMs);
                }
                if (fLastUiMs != null) {
                    fLastUiMs.setLong(timer, realMs);
                }
                if (fDeltaTicks != null) {
                    fDeltaTicks.setFloat(timer, 0.0f);
                }
                if (fRealtimeDeltaTicks != null) {
                    fRealtimeDeltaTicks.setFloat(timer, 0.0f);
                }
            }
            Game g = game;
            Ref r = ref;
            Object mc = g == null ? null : g.minecraft();
            if (mc != null && r != null) {
                Object mouse = g.optGet(mc, "mouseHandler");
                if (mouse != null) {
                    double realSec = readRealBlaze3dSeconds();
                    if (realSec >= 0.0) {
                        Field f = r.field(mouse.getClass(), "lastHandleMovementTime");
                        if (f == null) {
                            f = r.field(mouse.getClass(), "lastMouseEventTime");
                        }
                        if (f != null) {
                            f.setDouble(mouse, realSec);
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
            // best effort
        }
    }

    private double readRealBlaze3dSeconds() {
        try {
            ClassLoader cl = game != null && game.minecraft() != null
                    ? game.minecraft().getClass().getClassLoader()
                    : Thread.currentThread().getContextClassLoader();
            Class<?> glfw = Class.forName("org.lwjgl.glfw.GLFW", false, cl);
            Method getTime = glfw.getMethod("glfwGetTime");
            return ((Number) getTime.invoke(null)).doubleValue();
        } catch (Throwable t) {
            return System.nanoTime() / 1_000_000_000.0;
        }
    }

    /** Applies GLFW window visibility/focus hints only when Minecraft's main {@code Window} creates its window. */
    void handleBeforeGlfwCreateWindow() {
        if ("default".equals(windowMode)) {
            return;
        }
        if (!isMinecraftWindowCreationCall()) {
            return;
        }
        try {
            ClassLoader cl = Thread.currentThread().getContextClassLoader();
            Class<?> glfw = Class.forName("org.lwjgl.glfw.GLFW", false, cl);
            Method hint = glfw.getMethod("glfwWindowHint", int.class, int.class);
            if ("background".equals(windowMode)) {
                hint.invoke(null, GLFW_VISIBLE, GLFW_FALSE);
                hint.invoke(null, GLFW_FOCUSED, GLFW_FALSE);
                hint.invoke(null, GLFW_FOCUS_ON_SHOW, GLFW_FALSE);
                hint.invoke(null, GLFW_AUTO_ICONIFY, GLFW_FALSE);
            } else if ("visible".equals(windowMode)) {
                hint.invoke(null, GLFW_VISIBLE, GLFW_TRUE);
                hint.invoke(null, GLFW_FOCUSED, GLFW_FALSE);
                hint.invoke(null, GLFW_FOCUS_ON_SHOW, GLFW_FALSE);
                hint.invoke(null, GLFW_AUTO_ICONIFY, GLFW_FALSE);
            }
        } catch (Throwable t) {
            System.err.println("[calcite-probe] failed to apply GLFW window hints: " + t);
        }
    }

    // ---------------------------------------------------------------- context & patch planning

    private FrameContext snapshotContext(Object mc, Object windowObj, long idx, boolean rendered) {
        int fbW = 0, fbH = 0, winW = 0, winH = 0;
        Game g = game;
        if (g != null) {
            Object win = windowObj != null ? windowObj : (mc == null ? null : g.optCall(mc, "getWindow"));
            if (win != null) {
                fbW = Ref.intValue(g.optCall(win, "getWidth"), 0);
                fbH = Ref.intValue(g.optCall(win, "getHeight"), 0);
                winW = Ref.intValue(g.optCall(win, "getScreenWidth"), fbW);
                winH = Ref.intValue(g.optCall(win, "getScreenHeight"), fbH);
            }
            if ((fbW <= 0 || fbH <= 0) && mc != null) {
                Object target = mainRenderTarget(g, mc);
                if (target != null) {
                    fbW = Ref.intValue(g.optGet(target, "width"), fbW);
                    fbH = Ref.intValue(g.optGet(target, "height"), fbH);
                }
            }
        }
        if (winW <= 0) {
            winW = fbW;
        }
        if (winH <= 0) {
            winH = fbH;
        }
        double scale = winW > 0 && fbW > 0 ? (double) fbW / (double) winW : 1.0;
        return new FrameSnapshot(idx, rendered, fbW, fbH, winW, winH, scale, HookBridge.activeVirtualNanos());
    }

    static Object mainRenderTarget(Game g, Object mc) {
        Object target = g.optCall(mc, "getMainRenderTarget");
        if (target == null) {
            Object gameRenderer = g.optGet(mc, "gameRenderer");
            if (gameRenderer != null) {
                target = g.optCall(gameRenderer, "mainRenderTarget");
            }
        }
        return target;
    }

    /** Builds internalClassName -> patch specs for every candidate mapping table. */
    static Map<String, List<BytecodePatcher.PatchSpec>> buildPatchPlan(List<Mappings> mappingsList, boolean headless) {
        Map<String, List<BytecodePatcher.PatchSpec>> plan = new HashMap<String, List<BytecodePatcher.PatchSpec>>();
        addSpec(plan, "org/lwjgl/glfw/GLFW", new BytecodePatcher.PatchSpec(
                "glfwWaitEventsTimeout", "(D)V", null,
                BRIDGE_INTERNAL, "beforeGlfwWait", "(D)D",
                BytecodePatcher.Kind.STATIC_DOUBLE_ARG));
        if (!headless) {
            addSpec(plan, "org/lwjgl/glfw/GLFW", new BytecodePatcher.PatchSpec(
                    "nglfwCreateWindow", "(IIJJJ)J", null,
                    BRIDGE_INTERNAL, "beforeGlfwCreateWindow", "()V",
                    BytecodePatcher.Kind.VOID_ZERO_ARGS));
        }
        for (Mappings m : mappingsList) {
            // 1. Minecraft.runTick(boolean) -> onFrameStart
            addMapped(plan, m, "net.minecraft.client.Minecraft", "runTick", "(Z)V", "V",
                    new String[]{"boolean"}, "onFrameStart", "(Ljava/lang/Object;Z)V",
                    BytecodePatcher.Kind.VOID_THIS_BOOL);
            // 2. Window.updateDisplay(...) -> onFrameEnd (0-arg on <=1.21.1, 1-arg TracyFrameCapture on 1.21.2+)
            addMappedAnyArityVoid(plan, m, "com.mojang.blaze3d.platform.Window", "updateDisplay",
                    "onFrameEnd", "(Ljava/lang/Object;)V", BytecodePatcher.Kind.VOID_THIS);
            // 3. DeltaTracker$Timer.advanceTime(long, boolean) -> onAdvanceTime (1.21+)
            addMapped(plan, m, "net.minecraft.client.DeltaTracker$Timer", "advanceTime", "(JZ)I", "I",
                    new String[]{"long", "boolean"}, "onAdvanceTime", "(Ljava/lang/Object;JZ)I",
                    BytecodePatcher.Kind.INT_ADVANCE_2);
            // 4. Timer.advanceTime(long) -> onAdvanceTime (1.14 - 1.20.6)
            addMapped(plan, m, "net.minecraft.client.Timer", "advanceTime", "(J)I", "I",
                    new String[]{"long"}, "onAdvanceTime", "(Ljava/lang/Object;JZ)I",
                    BytecodePatcher.Kind.INT_ADVANCE_1);
            // 5. Util.getNanos() -> virtualTimeNanos (1.21.11 uses net.minecraft.util.Util, earlier net.minecraft.Util)
            addMapped(plan, m, "net.minecraft.util.Util", "getNanos", "()J", "J",
                    new String[0], "virtualTimeNanos", "()J",
                    BytecodePatcher.Kind.LONG_RETURN_NON_NEG);
            addMapped(plan, m, "net.minecraft.Util", "getNanos", "()J", "J",
                    new String[0], "virtualTimeNanos", "()J",
                    BytecodePatcher.Kind.LONG_RETURN_NON_NEG);
            // 6. Blaze3D.getTime() -> virtualTimeSeconds
            addMapped(plan, m, "com.mojang.blaze3d.Blaze3D", "getTime", "()D", "D",
                    new String[0], "virtualTimeSeconds", "()D",
                    BytecodePatcher.Kind.DOUBLE_RETURN_NON_NEG);
        }
        return plan;
    }

    private static void addMapped(Map<String, List<BytecodePatcher.PatchSpec>> plan, Mappings m,
                                  String officialClass, String officialMethod, String identityDesc, String retJvm,
                                  String[] officialParams, String bridgeMethod, String bridgeDesc,
                                  BytecodePatcher.Kind kind) {
        String runtimeClass = m.runtimeClass(officialClass);
        if (runtimeClass == null) {
            return;
        }
        String internal = runtimeClass.replace('.', '/');
        if (m.isIdentity()) {
            addSpec(plan, internal, new BytecodePatcher.PatchSpec(
                    officialMethod, identityDesc, null, BRIDGE_INTERNAL, bridgeMethod, bridgeDesc, kind));
            return;
        }
        Mappings.ClassEntry entry = m.byRuntime(runtimeClass);
        if (entry == null) {
            return;
        }
        for (Mappings.MethodEntry me : entry.methods(officialMethod)) {
            if (paramsEqual(me.paramTypes, officialParams)) {
                String desc = buildJvmDescriptor(m, me.paramTypes, retJvm);
                addSpec(plan, internal, new BytecodePatcher.PatchSpec(
                        me.runtimeName, desc, null, BRIDGE_INTERNAL, bridgeMethod, bridgeDesc, kind));
            }
        }
    }

    private static void addMappedAnyArityVoid(Map<String, List<BytecodePatcher.PatchSpec>> plan, Mappings m,
                                              String officialClass, String officialMethod,
                                              String bridgeMethod, String bridgeDesc, BytecodePatcher.Kind kind) {
        String runtimeClass = m.runtimeClass(officialClass);
        if (runtimeClass == null) {
            return;
        }
        String internal = runtimeClass.replace('.', '/');
        if (m.isIdentity()) {
            addSpec(plan, internal, new BytecodePatcher.PatchSpec(
                    officialMethod, null, ")V", BRIDGE_INTERNAL, bridgeMethod, bridgeDesc, kind));
            return;
        }
        Mappings.ClassEntry entry = m.byRuntime(runtimeClass);
        if (entry == null) {
            return;
        }
        for (Mappings.MethodEntry me : entry.methods(officialMethod)) {
            if (me.paramTypes.length <= 1) {
                String desc = buildJvmDescriptor(m, me.paramTypes, "V");
                addSpec(plan, internal, new BytecodePatcher.PatchSpec(
                        me.runtimeName, desc, null, BRIDGE_INTERNAL, bridgeMethod, bridgeDesc, kind));
            }
        }
    }

    private static void addSpec(Map<String, List<BytecodePatcher.PatchSpec>> plan, String internalClass,
                                BytecodePatcher.PatchSpec spec) {
        List<BytecodePatcher.PatchSpec> list = plan.get(internalClass);
        if (list == null) {
            list = new ArrayList<BytecodePatcher.PatchSpec>(2);
            plan.put(internalClass, list);
        }
        for (BytecodePatcher.PatchSpec existing : list) {
            if (existing.methodName.equals(spec.methodName)
                    && java.util.Objects.equals(existing.methodDesc, spec.methodDesc)
                    && java.util.Objects.equals(existing.descSuffix, spec.descSuffix)) {
                return;
            }
        }
        list.add(spec);
    }

    private static boolean paramsEqual(String[] actual, String[] expected) {
        if (actual.length != expected.length) {
            return false;
        }
        for (int i = 0; i < actual.length; i++) {
            if (!expected[i].equals(actual[i])) {
                return false;
            }
        }
        return true;
    }

    private static String buildJvmDescriptor(Mappings m, String[] officialParams, String retJvm) {
        StringBuilder sb = new StringBuilder("(");
        for (String p : officialParams) {
            sb.append(toJvmType(m.runtimeType(p)));
        }
        sb.append(')').append(retJvm);
        return sb.toString();
    }

    private static String toJvmType(String type) {
        StringBuilder prefix = new StringBuilder();
        while (type.endsWith("[]")) {
            prefix.append('[');
            type = type.substring(0, type.length() - 2);
        }
        if ("boolean".equals(type)) return prefix.append('Z').toString();
        if ("byte".equals(type)) return prefix.append('B').toString();
        if ("char".equals(type)) return prefix.append('C').toString();
        if ("short".equals(type)) return prefix.append('S').toString();
        if ("int".equals(type)) return prefix.append('I').toString();
        if ("long".equals(type)) return prefix.append('J').toString();
        if ("float".equals(type)) return prefix.append('F').toString();
        if ("double".equals(type)) return prefix.append('D').toString();
        if ("void".equals(type)) return prefix.append('V').toString();
        return prefix.append('L').append(type.replace('.', '/')).append(';').toString();
    }

    private boolean isMinecraftWindowCreationCall() {
        if (windowClassNames.isEmpty()) {
            return fallbackWindowHintApplied.compareAndSet(false, true);
        }
        for (StackTraceElement ste : Thread.currentThread().getStackTrace()) {
            if (windowClassNames.contains(ste.getClassName())) {
                return true;
            }
        }
        return false;
    }

    private static final class ClockEntry {
        final ClockHook hook;
        final AtomicBoolean closed = new AtomicBoolean();

        ClockEntry(ClockHook hook) {
            this.hook = hook;
        }
    }

    private static final class FrameWaiter {
        private int remaining;
        volatile long completedAtFrame;
        final CountDownLatch latch = new CountDownLatch(1);

        FrameWaiter(int count) {
            this.remaining = count;
        }

        void tick(long frameIdx) {
            if (remaining > 0 && --remaining == 0) {
                completedAtFrame = frameIdx;
                latch.countDown();
            }
        }
    }

    private static final class FrameSnapshot implements FrameContext {
        private final long frameIndex;
        private final boolean rendered;
        private final int fbW, fbH, winW, winH;
        private final double scaleFactor;
        private final long virtualTimeNanos;

        FrameSnapshot(long frameIndex, boolean rendered, int fbW, int fbH, int winW, int winH,
                      double scaleFactor, long virtualTimeNanos) {
            this.frameIndex = frameIndex;
            this.rendered = rendered;
            this.fbW = fbW;
            this.fbH = fbH;
            this.winW = winW;
            this.winH = winH;
            this.scaleFactor = scaleFactor;
            this.virtualTimeNanos = virtualTimeNanos;
        }

        @Override public long frameIndex() { return frameIndex; }
        @Override public boolean rendered() { return rendered; }
        @Override public int framebufferWidth() { return fbW; }
        @Override public int framebufferHeight() { return fbH; }
        @Override public int windowWidth() { return winW; }
        @Override public int windowHeight() { return winH; }
        @Override public double scaleFactor() { return scaleFactor; }
        @Override public long virtualTimeNanos() { return virtualTimeNanos; }
    }

    /** Convenience for tests/callers inspecting the last seen timer instance. */
    Object lastTimer() {
        return lastTimer;
    }

    static List<Mappings> loadCandidates(List<String> candidates) {
        List<Mappings> list = new ArrayList<Mappings>(candidates.size());
        for (String c : candidates) {
            try {
                list.add("official".equals(c) ? Mappings.identity() : Mappings.load(new File(c).toPath()));
            } catch (IOException e) {
                System.err.println("[calcite-probe] failed to pre-load mappings " + c + ": " + e);
            }
        }
        return list.isEmpty() ? Collections.<Mappings>emptyList() : list;
    }
}
