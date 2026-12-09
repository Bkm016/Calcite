package calcite.probe;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.ToIntFunction;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import calcite.probe.boot.HookBridge;

/**
 * Verifies {@link BytecodePatcher} by transforming real compiled classes (with branches, try/catch, tableswitch,
 * loops and uninitialized objects), loading them through a fresh ClassLoader so the JVM verifier validates the
 * patched StackMapTable and bytecode, and executing both pass-through and intercepted paths.
 */
class BytecodePatcherTest {

    /** Target fixture covering branchless hooks, early returns, try/catch, tableswitch and StackMapTable frames. */
    public static final class SampleTarget {
        public int runCalls;
        public int displayCalls;

        public void runTick(boolean renderLevel) {
            runCalls++;
            int bucket = renderLevel ? 1 : 0;
            try {
                // Exercises tableswitch alignment + StackMapTable + exception table shifting.
                switch (bucket) {
                    case 0:
                        runCalls += 10;
                        break;
                    case 1:
                        runCalls += 20;
                        break;
                    case 2:
                        runCalls += 30;
                        break;
                    default:
                        runCalls += 40;
                        break;
                }
            } catch (RuntimeException e) {
                runCalls = -1;
            }
            // Exercises ITEM_Uninitialized in StackMapTable (conditional constructor arg).
            String s = new String(renderLevel ? "a" : "b");
            if (s.length() == 0) {
                runCalls = -2;
            }
        }

        public void updateDisplay(Object tracy) {
            if (tracy != null) {
                displayCalls += 2;
            } else {
                displayCalls += 1;
            }
        }

        public int advanceTime2(long ms, boolean advanceGame) {
            return advanceGame ? (int) (ms % 7L) : 0;
        }

        public int advanceTime1(long ms) {
            // No branches in original method -> no original StackMapTable; patcher must synthesize one.
            return (int) (ms % 5L);
        }

        public int advanceTimeWithLoopAtZero(long ms, boolean advanceGame) {
            int acc = 0;
            while (ms > 0) {
                acc += advanceGame ? 1 : 2;
                ms--;
            }
            return acc;
        }

        public static long getNanos() {
            return 123456789L;
        }

        public static double getTime() {
            return 42.5;
        }

        public static long createWindow(int w, int h, long title, long mon, long share) {
            return (long) w * 1000L + h;
        }
    }

    @AfterEach
    void resetBridge() {
        HookBridge.clearVirtualClock();
        HookBridge.install(null);
    }

    @Test
    void patchesAllKindsAndPassesJvmBytecodeVerification() throws Exception {
        byte[] raw = readClassBytes(SampleTarget.class);
        String bridge = "calcite/probe/boot/HookBridge";
        byte[] patched = BytecodePatcher.patch(raw, Arrays.asList(
                new BytecodePatcher.PatchSpec("runTick", "(Z)V", null, bridge, "onFrameStart", "(Ljava/lang/Object;Z)V",
                        BytecodePatcher.Kind.VOID_THIS_BOOL),
                new BytecodePatcher.PatchSpec("updateDisplay", null, ")V", bridge, "onFrameEnd", "(Ljava/lang/Object;)V",
                        BytecodePatcher.Kind.VOID_THIS),
                new BytecodePatcher.PatchSpec("advanceTime2", "(JZ)I", null, bridge, "onAdvanceTime", "(Ljava/lang/Object;JZ)I",
                        BytecodePatcher.Kind.INT_ADVANCE_2),
                new BytecodePatcher.PatchSpec("advanceTime1", "(J)I", null, bridge, "onAdvanceTime", "(Ljava/lang/Object;JZ)I",
                        BytecodePatcher.Kind.INT_ADVANCE_1),
                new BytecodePatcher.PatchSpec("advanceTimeWithLoopAtZero", "(JZ)I", null, bridge, "onAdvanceTime", "(Ljava/lang/Object;JZ)I",
                        BytecodePatcher.Kind.INT_ADVANCE_2),
                new BytecodePatcher.PatchSpec("getNanos", "()J", null, bridge, "virtualTimeNanos", "()J",
                        BytecodePatcher.Kind.LONG_RETURN_NON_NEG),
                new BytecodePatcher.PatchSpec("getTime", "()D", null, bridge, "virtualTimeSeconds", "()D",
                        BytecodePatcher.Kind.DOUBLE_RETURN_NON_NEG),
                new BytecodePatcher.PatchSpec("createWindow", "(IIJJJ)J", null, bridge, "beforeGlfwCreateWindow", "()V",
                        BytecodePatcher.Kind.VOID_ZERO_ARGS)
        ));
        assertNotNull(patched, "patch should modify matching methods");

        Class<?> cls = definePatched(SampleTarget.class.getName(), patched);
        Object inst = cls.getDeclaredConstructor().newInstance();

        AtomicInteger starts = new AtomicInteger();
        AtomicInteger ends = new AtomicInteger();
        AtomicInteger glfwHints = new AtomicInteger();
        final int[] overrideTicks = {-1};

        HookBridge.install(new Object[]{
                (BiConsumer<Object, Boolean>) (mc, renderLevel) -> starts.addAndGet(renderLevel ? 10 : 1),
                (Consumer<Object>) win -> ends.incrementAndGet(),
                (ToIntFunction<Object[]>) args -> overrideTicks[0],
                (Runnable) glfwHints::incrementAndGet,
        });

        Method runTick = cls.getMethod("runTick", boolean.class);
        Method updateDisplay = cls.getMethod("updateDisplay", Object.class);
        Method advance2 = cls.getMethod("advanceTime2", long.class, boolean.class);
        Method advance1 = cls.getMethod("advanceTime1", long.class);
        Method advanceLoop = cls.getMethod("advanceTimeWithLoopAtZero", long.class, boolean.class);
        Method getNanos = cls.getMethod("getNanos");
        Method getTime = cls.getMethod("getTime");
        Method createWindow = cls.getMethod("createWindow", int.class, int.class, long.class, long.class, long.class);

        // Pass-through mode (hooks observe, virtual clock inactive).
        runTick.invoke(inst, true);
        runTick.invoke(inst, false);
        assertEquals(11, starts.get());
        assertEquals(32, cls.getField("runCalls").getInt(inst));

        updateDisplay.invoke(inst, new Object[]{null});
        updateDisplay.invoke(inst, "tracy");
        assertEquals(2, ends.get());
        assertEquals(3, cls.getField("displayCalls").getInt(inst));

        assertEquals(3, advance2.invoke(inst, 10L, true));
        assertEquals(2, advance1.invoke(inst, 12L));
        assertEquals(3, advanceLoop.invoke(inst, 3L, true));
        assertEquals(123456789L, getNanos.invoke(null));
        assertEquals(42.5, (Double) getTime.invoke(null), 1e-9);
        assertEquals(854480L, createWindow.invoke(null, 854, 480, 0L, 0L, 0L));
        assertEquals(1, glfwHints.get());

        // Active virtual clock & advanceTime override.
        overrideTicks[0] = 5;
        HookBridge.setVirtualClock(Thread.currentThread(), 999_000_000L, 7.25);
        assertEquals(5, advance2.invoke(inst, 10L, true));
        assertEquals(5, advance1.invoke(inst, 12L));
        assertEquals(5, advanceLoop.invoke(inst, 3L, true));
        assertEquals(999_000_000L, getNanos.invoke(null));
        assertEquals(7.25, (Double) getTime.invoke(null), 1e-9);

        // Other threads must still receive the real clock!
        final long[] otherNanos = new long[1];
        final double[] otherSec = new double[1];
        Thread bg = new Thread(() -> {
            try {
                otherNanos[0] = (Long) getNanos.invoke(null);
                otherSec[0] = (Double) getTime.invoke(null);
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        });
        bg.start();
        bg.join();
        assertEquals(123456789L, otherNanos[0], "background thread must not see virtual Util.getNanos()");
        assertEquals(42.5, otherSec[0], 1e-9, "background thread must not see virtual Blaze3D.getTime()");

        // Clearing virtual clock restores original behavior immediately.
        overrideTicks[0] = -1;
        HookBridge.clearVirtualClock();
        assertEquals(123456789L, getNanos.invoke(null));
        assertEquals(42.5, (Double) getTime.invoke(null), 1e-9);
    }

    @Test
    void returnsNullWhenNoMethodMatches() throws Exception {
        byte[] raw = readClassBytes(SampleTarget.class);
        byte[] result = BytecodePatcher.patch(raw, Collections.singletonList(
                new BytecodePatcher.PatchSpec("doesNotExist", "()V", null, "calcite/probe/boot/HookBridge", "beforeGlfwCreateWindow", "()V",
                        BytecodePatcher.Kind.VOID_ZERO_ARGS)));
        assertTrue(result == null);
    }

    @Test
    void returnsNullWhenConstantPoolWouldOverflowU2() throws Exception {
        byte[] raw = readClassBytes(SampleTarget.class);
        // Synthesize a valid classfile with constant_pool_count = 65534 by padding unused UTF-8 entries.
        int origCpCount = ((raw[8] & 0xFF) << 8) | (raw[9] & 0xFF);
        int pos = 10;
        for (int i = 1; i < origCpCount; i++) {
            int tag = raw[pos++] & 0xFF;
            switch (tag) {
                case 1: pos += 2 + (((raw[pos] & 0xFF) << 8) | (raw[pos + 1] & 0xFF)); break;
                case 7: case 8: case 16: case 19: case 20: pos += 2; break;
                case 15: pos += 3; break;
                case 3: case 4: case 9: case 10: case 11: case 12: case 17: case 18: pos += 4; break;
                case 5: case 6: pos += 8; i++; break;
                default: throw new IllegalStateException("unexpected tag " + tag);
            }
        }
        int pad = 65534 - origCpCount;
        ByteArrayOutputStream full = new ByteArrayOutputStream(raw.length + pad * 3);
        full.write(raw, 0, 8);
        full.write((65534 >>> 8) & 0xFF);
        full.write(65534 & 0xFF);
        full.write(raw, 10, pos - 10);
        for (int i = 0; i < pad; i++) {
            full.write(1); // CONSTANT_Utf8, empty
            full.write(0);
            full.write(0);
        }
        full.write(raw, pos, raw.length - pos);

        byte[] result = BytecodePatcher.patch(full.toByteArray(), Collections.singletonList(
                new BytecodePatcher.PatchSpec("createWindow", "(IIJJJ)J", null, "calcite/probe/boot/HookBridge", "beforeGlfwCreateWindow", "()V",
                        BytecodePatcher.Kind.VOID_ZERO_ARGS)));
        assertTrue(result == null, "patch must abort safely instead of overflowing u2 constant_pool_count");
    }

    private static byte[] readClassBytes(Class<?> cls) throws Exception {
        String path = "/" + cls.getName().replace('.', '/') + ".class";
        try (InputStream in = cls.getResourceAsStream(path)) {
            assertNotNull(in, "class resource missing: " + path);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private static Class<?> definePatched(final String name, final byte[] bytes) throws Exception {
        ClassLoader cl = new ClassLoader(BytecodePatcherTest.class.getClassLoader()) {
            @Override
            protected Class<?> loadClass(String n, boolean resolve) throws ClassNotFoundException {
                if (name.equals(n)) {
                    Class<?> defined = defineClass(n, bytes, 0, bytes.length);
                    if (resolve) {
                        resolveClass(defined);
                    }
                    return defined;
                }
                return super.loadClass(n, resolve);
            }
        };
        return cl.loadClass(name);
    }
}
