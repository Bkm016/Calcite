package calcite.probe;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.StringReader;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import calcite.probe.api.ClockHook;
import calcite.probe.boot.HookBridge;

/** Tests render/clock hook planning, fixed-timestep timer math, and framebuffer resolution scaling. */
class HooksTest {

    /** Plain stand-in matching Minecraft 1.21+'s {@code DeltaTracker$Timer} field layout. */
    public static final class FakeDeltaTrackerTimer {
        public float deltaTicks;
        public float deltaTickResidual;
        public float realtimeDeltaTicks;
        public long lastMs = 1000L;
        public long lastUiMs = 1000L;
        public float msPerTick = 50.0f;
    }

    /** Plain stand-in matching Minecraft 1.14–1.20.6's {@code Timer} field layout. */
    public static final class FakeLegacyTimer {
        public float tickDelta;
        public float partialTick;
        public long lastMs = 2000L;
        public float msPerTick = 50.0f;
    }

    @AfterEach
    void tearDown() {
        HookBridge.clearVirtualClock();
        HookBridge.install(null);
    }

    @Test
    void buildPatchPlanResolvesExactObfuscatedDescriptorsWithoutOverloadCollisions() throws Exception {
        String proguard = String.join("\n",
                "com.mojang.blaze3d.TracyFrameCapture -> fwf:",
                "com.mojang.blaze3d.platform.Window -> fyk:",
                "    10:12:void setErrorSection(java.lang.String) -> a",
                "    20:22:void updateVsync(boolean) -> a",
                "    313:318:void updateDisplay(com.mojang.blaze3d.TracyFrameCapture) -> a",
                "net.minecraft.client.Minecraft -> gfj:",
                "    1317:1454:void runTick(boolean) -> d",
                "net.minecraft.client.DeltaTracker$Timer -> gez$b:",
                "    38:42:int advanceTime(long,boolean) -> a",
                "net.minecraft.util.Util -> bhs:",
                "    147:147:long getNanos() -> d",
                "com.mojang.blaze3d.Blaze3D -> fvz:",
                "    13:13:double getTime() -> b",
                "");
        Mappings m = Mappings.parse(new StringReader(proguard));
        Map<String, List<BytecodePatcher.PatchSpec>> plan = Hooks.buildPatchPlan(Collections.singletonList(m), false);

        List<BytecodePatcher.PatchSpec> winSpecs = plan.get("fyk");
        assertNotNull(winSpecs);
        assertEquals(1, winSpecs.size(), "must only patch updateDisplay, not setErrorSection/updateVsync");
        assertEquals("a", winSpecs.get(0).methodName);
        assertEquals("(Lfwf;)V", winSpecs.get(0).methodDesc);

        assertEquals("(Z)V", plan.get("gfj").get(0).methodDesc);
        assertEquals("d", plan.get("gfj").get(0).methodName);
        assertEquals("(JZ)I", plan.get("gez$b").get(0).methodDesc);
        assertEquals("()J", plan.get("bhs").get(0).methodDesc);
        assertEquals("()D", plan.get("fvz").get(0).methodDesc);
        assertNotNull(plan.get("org/lwjgl/glfw/GLFW"));
    }

    @Test
    void fixedTimestepClockAdvancesExactTicksWithoutDriftAndRestoresCleanly() throws Exception {
        Hooks hooks = new Hooks("default");
        Ref ref = new Ref(Mappings.identity(), HooksTest.class.getClassLoader());
        hooks.attachGame(new Game(ref, false), ref);
        hooks.wireBridge();

        FakeDeltaTrackerTimer timer = new FakeDeltaTrackerTimer();
        // Before hooking: passes through (-1).
        assertEquals(-1, HookBridge.onAdvanceTime(timer, 5000L, true));
        assertFalse(HookBridge.isVirtualClockActive());

        // Hook at 60 fps (1/60s per frame -> 60 frames = exactly 20 ticks).
        ClockHook sixtyFps = (realMs, advanceGame) -> 1.0 / 60.0;
        AutoCloseable handle = hooks.hookClock(sixtyFps);

        int totalTicks = 0;
        long firstVirtualNanos = -1;
        long prevVirtualNanos = -1;
        for (int f = 0; f < 60; f++) {
            // Simulate jittery real wall-clock timestamps; virtual clock must ignore them.
            int ticks = HookBridge.onAdvanceTime(timer, 5000L + f * 97L, true);
            assertTrue(ticks >= 0);
            totalTicks += ticks;
            long vNanos = HookBridge.virtualTimeNanos();
            assertTrue(vNanos > 0);
            if (firstVirtualNanos < 0) {
                firstVirtualNanos = vNanos;
            } else {
                long step = vNanos - prevVirtualNanos;
                assertTrue(step >= 16_666_666L && step <= 16_666_667L, "step was " + step);
            }
            prevVirtualNanos = vNanos;
            assertEquals(1.0f / 3.0f, timer.deltaTicks, 1e-5f);
            assertEquals(1.0f / 3.0f, timer.realtimeDeltaTicks, 1e-5f);
        }
        assertEquals(20, totalTicks, "60 frames at 60fps must advance exactly 20 game ticks");
        assertEquals(0.0f, timer.deltaTickResidual, 1e-5f, "residual after exact 1s must be 0");
        assertEquals(59 * (1_000_000_000.0 / 60.0), prevVirtualNanos - firstVirtualNanos, 2.0);

        // Close hook -> virtual clock turns off immediately; transition frame returns 0 and re-anchors to real wall time.
        handle.close();
        assertFalse(HookBridge.isVirtualClockActive());
        long beforeMs = System.nanoTime() / 1_000_000L;
        assertEquals(0, HookBridge.onAdvanceTime(timer, 99_999_999L, true));
        long afterMs = System.nanoTime() / 1_000_000L;
        assertTrue(timer.lastMs >= beforeMs - 10 && timer.lastMs <= afterMs + 10,
                "lastMs must be re-anchored to true wall time, not stale virtual arg");
        assertTrue(timer.lastUiMs >= beforeMs - 10 && timer.lastUiMs <= afterMs + 10,
                "lastUiMs must be re-anchored to true wall time");
        // Subsequent frame passes cleanly through to vanilla advanceTime (-1).
        assertEquals(-1, HookBridge.onAdvanceTime(timer, afterMs + 16L, true));
    }

    @Test
    void clockHookExceptionAndHandbackClearVirtualClockAndReanchorToRealWallTime() throws Exception {
        Hooks hooks = new Hooks("default");
        Ref ref = new Ref(Mappings.identity(), HooksTest.class.getClassLoader());
        hooks.attachGame(new Game(ref, false), ref);
        hooks.wireBridge();

        FakeDeltaTrackerTimer timer = new FakeDeltaTrackerTimer();
        AtomicBoolean shouldThrow = new AtomicBoolean(false);
        AtomicBoolean handBack = new AtomicBoolean(false);

        AutoCloseable h = hooks.hookClock((realMs, advance) -> {
            if (shouldThrow.get()) {
                throw new RuntimeException("boom");
            }
            if (handBack.get()) {
                return 0.0;
            }
            return 1.0; // advance 1 virtual second per call to create huge drift from wall time
        });

        // Advance 30 virtual seconds so virtual time drifts 30,000ms ahead of real wall time.
        for (int i = 0; i < 30; i++) {
            HookBridge.onAdvanceTime(timer, 1000L + i, true);
        }
        assertTrue(HookBridge.isVirtualClockActive());
        long driftedVirtualMs = HookBridge.virtualTimeNanos() / 1_000_000L;

        // 1) Hook hands control back (returns 0): must clear virtual clock and anchor to TRUE wall time, not driftedVirtualMs.
        handBack.set(true);
        long wallBefore = System.nanoTime() / 1_000_000L;
        assertEquals(0, HookBridge.onAdvanceTime(timer, driftedVirtualMs, true));
        long wallAfter = System.nanoTime() / 1_000_000L;
        assertFalse(HookBridge.isVirtualClockActive());
        assertTrue(timer.lastMs >= wallBefore - 10 && timer.lastMs <= wallAfter + 10);
        assertEquals(-1, HookBridge.onAdvanceTime(timer, wallAfter + 16L, true));

        // 2) Re-engage virtual clock, then throw from ClockHook: must clear virtual clock & re-anchor (never leave frozen).
        handBack.set(false);
        HookBridge.onAdvanceTime(timer, wallAfter + 32L, true);
        assertTrue(HookBridge.isVirtualClockActive());
        shouldThrow.set(true);
        assertEquals(0, HookBridge.onAdvanceTime(timer, driftedVirtualMs, true));
        assertFalse(HookBridge.isVirtualClockActive(), "exception in ClockHook must not leave virtual clock frozen");
        assertEquals(-1, HookBridge.onAdvanceTime(timer, System.nanoTime() / 1_000_000L, true));
        h.close();
    }

    @Test
    void duplicateClockHookHandlesCloseIndependentlyAndWaitFramesRunsAfterEndHooks() throws Exception {
        Hooks hooks = new Hooks("default");
        Ref ref = new Ref(Mappings.identity(), HooksTest.class.getClassLoader());
        hooks.attachGame(new Game(ref, false), ref);
        hooks.wireBridge();

        // Register the exact same hook instance twice; closing handle 1 twice must leave handle 2 active.
        ClockHook shared = (realMs, advance) -> 1.0 / 60.0;
        AutoCloseable h1 = hooks.hookClock(shared);
        AutoCloseable h2 = hooks.hookClock(shared);
        h1.close();
        h1.close(); // idempotent
        FakeDeltaTrackerTimer timer = new FakeDeltaTrackerTimer();
        assertTrue(HookBridge.onAdvanceTime(timer, 1000L, true) >= 0, "second registration must remain active");
        assertTrue(HookBridge.isVirtualClockActive());
        h2.close();
        assertFalse(HookBridge.isVirtualClockActive());

        // waitRenderedFrames must only release AFTER onFrame endHooks complete for that frame.
        AtomicInteger captured = new AtomicInteger();
        CountDownLatch enteredOnFrame = new CountDownLatch(1);
        CountDownLatch releaseOnFrame = new CountDownLatch(1);
        AutoCloseable fh = hooks.onFrame(ctx -> {
            enteredOnFrame.countDown();
            try {
                releaseOnFrame.await(2, TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            captured.incrementAndGet();
        });

        // Mark frame hook active via reflection for test.
        java.lang.reflect.Field fActive = Hooks.class.getDeclaredField("frameHookActive");
        fActive.setAccessible(true);
        fActive.setBoolean(hooks, true);

        AtomicInteger capturedWhenWaitReturned = new AtomicInteger(-1);
        Thread waiterThread = new Thread(() -> {
            try {
                hooks.waitRenderedFrames(1, 2000);
                capturedWhenWaitReturned.set(captured.get());
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        });
        waiterThread.start();
        // Give waiterThread a moment to enqueue its FrameWaiter before pumping a frame.
        Thread.sleep(30);

        Thread renderThread = new Thread(() -> {
            HookBridge.onFrameStart(null, true);
            HookBridge.onFrameEnd(null);
        });
        renderThread.start();
        assertTrue(enteredOnFrame.await(2, TimeUnit.SECONDS));
        releaseOnFrame.countDown();
        renderThread.join(2000);
        waiterThread.join(2000);
        fh.close();
        assertEquals(1, capturedWhenWaitReturned.get(), "waitRenderedFrames must not complete before onFrame captures");
    }

    @Test
    void fixedTimestepSupportsLegacyTimerAndFrameHooks() throws Exception {
        Hooks hooks = new Hooks("default");
        Ref ref = new Ref(Mappings.identity(), HooksTest.class.getClassLoader());
        hooks.attachGame(new Game(ref, false), ref);
        hooks.wireBridge();

        FakeLegacyTimer legacy = new FakeLegacyTimer();
        AutoCloseable clockHandle = hooks.hookClock((realMs, advance) -> 1.0 / 30.0);
        int ticks = 0;
        for (int i = 0; i < 30; i++) {
            ticks += HookBridge.onAdvanceTime(legacy, 1000L + i * 5L, true);
        }
        assertEquals(20, ticks, "30 frames at 30fps must advance exactly 20 ticks on legacy Timer");
        clockHandle.close();

        AtomicInteger startCount = new AtomicInteger();
        AtomicInteger endCount = new AtomicInteger();
        AutoCloseable s = hooks.onFrameStart(ctx -> startCount.incrementAndGet());
        AutoCloseable e = hooks.onFrame(ctx -> endCount.incrementAndGet());
        HookBridge.onFrameStart(null, true);
        HookBridge.onFrameEnd(null);
        assertEquals(1, startCount.get());
        assertEquals(1, endCount.get());
        s.close();
        e.close();
        HookBridge.onFrameStart(null, true);
        HookBridge.onFrameEnd(null);
        assertEquals(1, startCount.get());
        assertEquals(1, endCount.get());
    }

    @Test
    void resolveOutputSizeHandlesRetinaScalingAndEvenDimensions() {
        // Retina 2x: 1708x960 framebuffer, 854x480 logical window
        assertArrayEquals(new int[]{1708, 960}, FramebufferRecorder.resolveOutputSize(1708, 960, 854, 480, null, null, null));
        assertArrayEquals(new int[]{1708, 960}, FramebufferRecorder.resolveOutputSize(1708, 960, 854, 480, null, null, "native"));
        assertArrayEquals(new int[]{854, 480}, FramebufferRecorder.resolveOutputSize(1708, 960, 854, 480, null, null, "logical"));
        assertArrayEquals(new int[]{854, 480}, FramebufferRecorder.resolveOutputSize(1708, 960, 854, 480, null, null, 0.5));
        // Odd framebuffer dimensions rounded down to even
        assertArrayEquals(new int[]{854, 480}, FramebufferRecorder.resolveOutputSize(855, 481, 855, 481, null, null, "native"));
        // Explicit width preserves aspect ratio
        assertArrayEquals(new int[]{1280, 720}, FramebufferRecorder.resolveOutputSize(2560, 1440, 1280, 720, 1280, null, null));
        // Explicit height preserves aspect ratio
        assertArrayEquals(new int[]{1280, 720}, FramebufferRecorder.resolveOutputSize(2560, 1440, 1280, 720, null, 720, null));
        // Explicit odd width & height rounded to even
        assertArrayEquals(new int[]{1280, 720}, FramebufferRecorder.resolveOutputSize(1708, 960, 854, 480, 1281, 721, null));
        // Invalid scale or oversized derived resolution rejected
        assertThrows(ProbeException.class, () -> FramebufferRecorder.resolveOutputSize(1280, 720, 1280, 720, null, null, -1.0));
        assertThrows(ProbeException.class, () -> FramebufferRecorder.resolveOutputSize(1280, 720, 1280, 720, null, null, "bogus"));
        assertThrows(ProbeException.class, () -> FramebufferRecorder.resolveOutputSize(3840, 2160, 1920, 1080, null, null, 4.0));
        assertThrows(ProbeException.class, () -> FramebufferRecorder.resolveOutputSize(3840, 1080, 3840, 1080, null, 4320, null));
    }
}
