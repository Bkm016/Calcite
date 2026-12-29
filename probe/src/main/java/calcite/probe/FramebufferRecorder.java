package calcite.probe;

import java.io.BufferedOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.LockSupport;

import calcite.probe.api.ClockHook;
import calcite.probe.api.FrameContext;
import calcite.probe.api.FrameHook;

/**
 * Cross-platform OpenGL framebuffer video recorder backed by an asynchronous triple-PBO ring.
 *
 * <p>Captures rendered frames directly on Minecraft's render thread (before {@code glfwSwapBuffers}) without stealing
 * window focus or disturbing mouse capture, handles macOS Retina scaling and mid-recording window resizes via an
 * offscreen blit FBO when needed, and streams raw RGBA frames over a local loopback TCP socket directly to ffmpeg.</p>
 *
 * <p>Supports two recording clocks:
 * <ul>
 *   <li>{@code realtime}: wall-clock sampling to the target fps (never blocks gameplay; drops on encoder backpressure).</li>
 *   <li>{@code fixed}: deterministic {@code 1/fps} client clock takeover via {@link Hooks#hookClock} (zero frame drops,
 *       zero duplicate frames, unaffected by render stalls, and isolated to the client render thread).</li>
 * </ul>
 * </p>
 */
final class FramebufferRecorder implements Ops.Module {

    private static final int PBO_COUNT = 3;
    private static final int POOL_CAPACITY = 6;
    private static final int ACCEPT_TIMEOUT_MS = 15_000;
    private static final int MAX_REALTIME_REPEAT = 6;
    private static final int MAX_OUTPUT_WIDTH = 7680;
    private static final int MAX_OUTPUT_HEIGHT = 4320;
    private static final FramePacket EOF_PACKET = new FramePacket(null, 0);

    // OpenGL constants (OpenGL 3.0 Core, compatible with macOS 4.1 Core, Linux Mesa/NVIDIA/AMD and Windows).
    private static final int GL_TEXTURE_2D = 0x0DE1;
    private static final int GL_RGBA = 0x1908;
    private static final int GL_RGBA8 = 0x8058;
    private static final int GL_UNSIGNED_BYTE = 0x1401;
    private static final int GL_BACK = 0x0405;
    private static final int GL_LINEAR = 0x2601;
    private static final int GL_CLAMP_TO_EDGE = 0x812F;
    private static final int GL_TEXTURE_MIN_FILTER = 0x2801;
    private static final int GL_TEXTURE_MAG_FILTER = 0x2800;
    private static final int GL_TEXTURE_WRAP_S = 0x2802;
    private static final int GL_TEXTURE_WRAP_T = 0x2803;
    private static final int GL_COLOR_BUFFER_BIT = 0x4000;

    private static final int GL_SCISSOR_TEST = 0x0C11;
    private static final int GL_FRAMEBUFFER_SRGB = 0x8DB9;
    private static final int GL_READ_BUFFER = 0x0C02;
    private static final int GL_PACK_ROW_LENGTH = 0x0D02;
    private static final int GL_PACK_SKIP_ROWS = 0x0D03;
    private static final int GL_PACK_SKIP_PIXELS = 0x0D04;
    private static final int GL_PACK_ALIGNMENT = 0x0D05;
    private static final int GL_TEXTURE_BINDING_2D = 0x8069;

    private static final int GL_READ_ONLY = 0x88B8;
    private static final int GL_STREAM_READ = 0x88E1;
    private static final int GL_PIXEL_PACK_BUFFER = 0x88EB;
    private static final int GL_PIXEL_PACK_BUFFER_BINDING = 0x88ED;

    private static final int GL_DRAW_FRAMEBUFFER_BINDING = 0x8CA6;
    private static final int GL_READ_FRAMEBUFFER = 0x8CA8;
    private static final int GL_DRAW_FRAMEBUFFER = 0x8CA9;
    private static final int GL_READ_FRAMEBUFFER_BINDING = 0x8CAA;
    private static final int GL_COLOR_ATTACHMENT0 = 0x8CE0;

    private final Game game;
    private final Hooks hooks;
    private final EventSink sink;

    private volatile GlBindings gl;
    private final Object sessionLock = new Object();
    private CaptureSession active;
    private Map<String, Object> lastCompletedSummary;

    FramebufferRecorder(Game game, Hooks hooks, EventSink sink) {
        this.game = game;
        this.hooks = hooks;
        this.sink = sink;
    }

    @Override
    public void register(Ops ops) {
        ops.add("record.start", a -> start(
                a.integer("fps", 30),
                a.str("clock", "realtime"),
                a.optInt("width"),
                a.optInt("height"),
                a.raw().get("scale"),
                a.integer("maxFrames", 0),
                a.flag("pace", true)));
        ops.add("record.stop", a -> stop());
        ops.add("record.status", a -> status());
        ops.add("record.wait_frames", a -> waitFrames(a.integer("count", 1), a.millis("timeoutMs", 60_000)));
    }

    Map<String, Object> start(int fps, String clock, Integer reqWidth, Integer reqHeight, Object scaleOpt,
                              int maxFrames, boolean pace) throws Exception {
        if (game.headless()) {
            throw new ProbeException("headless", "Framebuffer recording needs a renderer; start the client with render \"on-demand\" or \"always\"");
        }
        if (fps < 1 || fps > 120) {
            throw new ProbeException("bad_request", "fps must be between 1 and 120 (got " + fps + ")");
        }
        if (!"realtime".equals(clock) && !"fixed".equals(clock)) {
            throw new ProbeException("bad_request", "clock must be \"realtime\" or \"fixed\" (got \"" + clock + "\")");
        }
        if (maxFrames < 0) {
            throw new ProbeException("bad_request", "maxFrames must be >= 0 (got " + maxFrames + ")");
        }
        if (!hooks.isFrameHookActive()) {
            throw new ProbeException("unsupported", "Render frame hook is not active in this Minecraft version");
        }
        final boolean fixedClock = "fixed".equals(clock);
        if (fixedClock && !hooks.isClockHookActive()) {
            throw new ProbeException("unsupported", "Fixed-timestep clock hook is not active in this Minecraft version");
        }

        final Object mc = game.requireMinecraft();
        final GlBindings bindings = resolveGl(mc);

        // Read live framebuffer and logical window dimensions on the render thread.
        final int[] dims = game.onGameThread(() -> readDimensions(mc), Game.TIMEOUT_MS);
        int fbW = dims[0];
        int fbH = dims[1];
        int winW = dims[2];
        int winH = dims[3];
        if (fbW < 2 || fbH < 2) {
            throw new ProbeException("no_framebuffer", "Framebuffer has no valid size (" + fbW + "x" + fbH + ")");
        }

        int[] outSize = resolveOutputSize(fbW, fbH, winW, winH, reqWidth, reqHeight, scaleOpt);
        int outW = outSize[0];
        int outH = outSize[1];
        double scaleFactor = winW > 0 ? Math.round(((double) fbW / (double) winW) * 100.0) / 100.0 : 1.0;

        CaptureSession session;
        synchronized (sessionLock) {
            if (active != null && !active.isDone()) {
                throw new ProbeException("already_recording", "A framebuffer recording is already running");
            }
            active = null;
            lastCompletedSummary = null;
            session = new CaptureSession(bindings, mc, fps, fixedClock, outW, outH, fbW, fbH, winW, winH, scaleFactor, maxFrames, pace);
            active = session;
        }
        try {
            session.start();
        } catch (Throwable t) {
            synchronized (sessionLock) {
                if (active == session) {
                    active = null;
                }
            }
            session.abort();
            throw ProbeException.unwrap(t);
        }

        Map<String, Object> result = new LinkedHashMap<String, Object>();
        result.put("port", session.port);
        result.put("width", outW);
        result.put("height", outH);
        result.put("framebufferWidth", fbW);
        result.put("framebufferHeight", fbH);
        result.put("windowWidth", winW);
        result.put("windowHeight", winH);
        result.put("scaleFactor", scaleFactor);
        result.put("fps", fps);
        result.put("clock", clock);
        if (maxFrames > 0) {
            result.put("maxFrames", maxFrames);
        }
        return result;
    }

    Map<String, Object> stop() throws Exception {
        CaptureSession session;
        synchronized (sessionLock) {
            session = active;
            if (session == null) {
                if (lastCompletedSummary != null) {
                    Map<String, Object> copy = new LinkedHashMap<String, Object>(lastCompletedSummary);
                    lastCompletedSummary = null;
                    return copy;
                }
                throw new ProbeException("not_recording", "No framebuffer recording is currently running");
            }
        }
        Map<String, Object> summary = session.stopAndAwait();
        synchronized (sessionLock) {
            if (active == session) {
                active = null;
            }
            lastCompletedSummary = null;
        }
        return summary;
    }

    Map<String, Object> status() {
        CaptureSession session;
        synchronized (sessionLock) {
            session = active;
        }
        if (session == null) {
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("active", false);
            return m;
        }
        return session.statusMap();
    }

    Map<String, Object> waitFrames(int count, long timeoutMs) throws Exception {
        long at = hooks.waitRenderedFrames(count, timeoutMs);
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        out.put("framesWaited", count);
        out.put("frameIndex", at);
        return out;
    }

    // ---------------------------------------------------------------- dimension math

    private int[] readDimensions(Object mc) {
        int fbW = 0, fbH = 0, winW = 0, winH = 0;
        Object target = Hooks.mainRenderTarget(game, mc);
        if (target != null) {
            fbW = Ref.intValue(game.optGet(target, "width"), 0);
            fbH = Ref.intValue(game.optGet(target, "height"), 0);
        }
        Object win = game.optCall(mc, "getWindow");
        if (win != null) {
            if (fbW <= 0 || fbH <= 0) {
                fbW = Ref.intValue(game.optCall(win, "getWidth"), fbW);
                fbH = Ref.intValue(game.optCall(win, "getHeight"), fbH);
            }
            winW = Ref.intValue(game.optCall(win, "getScreenWidth"), fbW);
            winH = Ref.intValue(game.optCall(win, "getScreenHeight"), fbH);
        }
        if (winW <= 0) winW = fbW;
        if (winH <= 0) winH = fbH;
        return new int[]{fbW, fbH, winW, winH};
    }

    static int evenDimension(int n) {
        if (n < 2) {
            return 2;
        }
        return (n & 1) == 0 ? n : n - 1;
    }

    static int[] resolveOutputSize(int fbW, int fbH, int winW, int winH,
                                   Integer reqWidth, Integer reqHeight, Object scaleOpt) {
        long w;
        long h;
        if (reqWidth != null || reqHeight != null) {
            if (reqWidth != null && (reqWidth < 2 || reqWidth > MAX_OUTPUT_WIDTH)) {
                throw new ProbeException("bad_request", "width must be between 2 and " + MAX_OUTPUT_WIDTH + " (got " + reqWidth + ")");
            }
            if (reqHeight != null && (reqHeight < 2 || reqHeight > MAX_OUTPUT_HEIGHT)) {
                throw new ProbeException("bad_request", "height must be between 2 and " + MAX_OUTPUT_HEIGHT + " (got " + reqHeight + ")");
            }
            if (reqWidth != null && reqHeight != null) {
                w = evenDimension(reqWidth);
                h = evenDimension(reqHeight);
            } else if (reqWidth != null) {
                w = evenDimension(reqWidth);
                h = evenDimensionLong(Math.round(reqWidth * ((double) fbH / (double) fbW)));
            } else {
                h = evenDimension(reqHeight);
                w = evenDimensionLong(Math.round(reqHeight * ((double) fbW / (double) fbH)));
            }
        } else if ("logical".equals(scaleOpt)) {
            w = evenDimension(winW > 0 ? winW : fbW);
            h = evenDimension(winH > 0 ? winH : fbH);
        } else if (scaleOpt instanceof Number) {
            double s = ((Number) scaleOpt).doubleValue();
            if (!Double.isFinite(s) || s <= 0.0 || s > 4.0) {
                throw new ProbeException("bad_request", "scale must be \"native\", \"logical\", or a number in (0, 4] (got " + scaleOpt + ")");
            }
            w = evenDimensionLong(Math.round(fbW * s));
            h = evenDimensionLong(Math.round(fbH * s));
        } else if (scaleOpt != null && !"native".equals(scaleOpt)) {
            throw new ProbeException("bad_request", "scale must be \"native\", \"logical\", or a positive number (got " + scaleOpt + ")");
        } else {
            w = evenDimension(fbW);
            h = evenDimension(fbH);
        }
        if (w < 2 || w > MAX_OUTPUT_WIDTH || h < 2 || h > MAX_OUTPUT_HEIGHT) {
            throw new ProbeException("bad_request",
                    "Resolved output resolution " + w + "x" + h + " exceeds supported bounds (2x2 to "
                            + MAX_OUTPUT_WIDTH + "x" + MAX_OUTPUT_HEIGHT + ")");
        }
        return new int[]{(int) w, (int) h};
    }

    private static long evenDimensionLong(long n) {
        if (n < 2L) {
            return 2L;
        }
        return (n & 1L) == 0L ? n : n - 1L;
    }

    // ---------------------------------------------------------------- capture session

    private final class CaptureSession {
        private final GlBindings gl;
        private final Object mc;
        private final int fps;
        private final boolean fixedClock;
        private final int outW;
        private final int outH;
        private final int frameBytes;
        private final int initialFbW;
        private final int initialFbH;
        private final int initialWinW;
        private final int initialWinH;
        private final double scaleFactor;
        private final int maxFrames;
        private final boolean pace;
        private final long frameIntervalNanos;
        private final double fixedStepSeconds;

        private final ServerSocket serverSocket;
        final int port;
        private final ArrayBlockingQueue<byte[]> freePool;
        private final ArrayBlockingQueue<FramePacket> writeQueue;
        private final Thread writerThread;
        private final CountDownLatch glCleanedLatch = new CountDownLatch(1);
        private final CountDownLatch writerDoneLatch = new CountDownLatch(1);

        private volatile boolean armed;
        private volatile boolean stopping;
        private volatile boolean aborted;
        private volatile boolean eofSignaled;
        private volatile boolean writerExited;
        private volatile boolean glCleaned;
        private volatile boolean done;
        private volatile String error;
        private volatile Socket clientSocket;

        private AutoCloseable frameHookHandle;
        private AutoCloseable clockHookHandle;
        private AutoCloseable startHookHandle;
        private volatile AutoCloseable limiter;
        private long firstVirtualNanos = -1L;
        private long lastVirtualNanos = -1L;
        private int leadFrames = -1;
        private boolean limiterChanged;

        // Render-thread-only state.
        private boolean glInitialized;
        private final int[] pboIds = new int[PBO_COUNT];
        private final boolean[] pboPending = new boolean[PBO_COUNT];
        private final int[] pboRepeat = new int[PBO_COUNT];
        private int writeCursor;
        private int readFbo;
        private int scaleFbo;
        private int scaleTex;
        private boolean stepPendingForFrame;
        private long nextSampleNanos;
        private long nextPaceDeadlineNanos;
        private int pendingRealtimeDrops;

        // Counters (read across threads).
        private final AtomicInteger capturedFrames = new AtomicInteger();
        private final AtomicInteger writtenFrames = new AtomicInteger();
        private final AtomicInteger droppedFrames = new AtomicInteger();

        CaptureSession(GlBindings gl, Object mc, int fps, boolean fixedClock, int outW, int outH,
                       int fbW, int fbH, int winW, int winH, double scaleFactor, int maxFrames, boolean pace) throws IOException {
            this.gl = gl;
            this.mc = mc;
            this.fps = fps;
            this.fixedClock = fixedClock;
            this.outW = outW;
            this.outH = outH;
            long bytesLong = (long) outW * (long) outH * 4L;
            if (bytesLong <= 0L || bytesLong > Integer.MAX_VALUE) {
                throw new ProbeException("bad_request", "Frame buffer byte size out of range for " + outW + "x" + outH);
            }
            this.frameBytes = (int) bytesLong;
            this.initialFbW = fbW;
            this.initialFbH = fbH;
            this.initialWinW = winW;
            this.initialWinH = winH;
            this.scaleFactor = scaleFactor;
            this.maxFrames = maxFrames;
            this.pace = pace;
            this.frameIntervalNanos = Math.round(1_000_000_000.0 / fps);
            this.fixedStepSeconds = 1.0 / fps;

            // A short clip cannot use more buffers than frames. Allocate before opening the socket.
            int buffers = maxFrames > 0 ? Math.min(maxFrames, POOL_CAPACITY) : POOL_CAPACITY;
            this.freePool = new ArrayBlockingQueue<byte[]>(POOL_CAPACITY);
            for (int i = 0; i < buffers; i++) {
                this.freePool.add(new byte[frameBytes]);
            }
            this.writeQueue = new ArrayBlockingQueue<FramePacket>(POOL_CAPACITY + 2);

            // Bind explicitly to IPv4 127.0.0.1 to match ffmpeg's tcp://127.0.0.1:<port> regardless of preferIPv6Addresses.
            InetAddress ipv4Loopback = InetAddress.getByAddress(new byte[]{127, 0, 0, 1});
            ServerSocket sock = new ServerSocket(0, 1, ipv4Loopback);
            try {
                sock.setSoTimeout(ACCEPT_TIMEOUT_MS);
            } catch (Throwable t) {
                closeQuietly(sock);
                throw t;
            }
            this.serverSocket = sock;
            this.port = sock.getLocalPort();

            this.writerThread = new Thread(this::runWriter, "calcite-fb-writer");
            this.writerThread.setDaemon(true);
        }

        void start() {
            if (fixedClock) {
                // Frame-start extensions see the clock before advanceTime. Measure the actual lead.
                startHookHandle = hooks.onFrameStart(ctx -> {
                    if (armed && ctx.rendered() && ctx.virtualTimeNanos() >= 0 && leadFrames < 0) {
                        leadFrames = capturedFrames.get();
                    }
                });
                clockHookHandle = hooks.hookClock(new ClockHook() {
                    @Override
                    public double deltaSeconds(long realTimeMillis, boolean advanceGameTime) {
                        if (!armed || stopping || !advanceGameTime || !hooks.isLastFrameRendered()) {
                            return -1.0;
                        }
                        if (maxFrames > 0 && capturedFrames.get() >= maxFrames) {
                            return -1.0;
                        }
                        if (!pace && capturedFrames.get() == 0 && limiter == null) {
                            limiter = game.unlimitFrames(mc);
                            limiterChanged = limiter != null;
                        }
                        stepPendingForFrame = true;
                        return fixedStepSeconds;
                    }
                });
            }
            frameHookHandle = hooks.onFrame(new FrameHook() {
                @Override
                public void onFrame(FrameContext ctx) {
                    onRenderFrame(ctx);
                }
            });
            writerThread.start();
        }

        boolean isDone() {
            return done;
        }

        private void onRenderFrame(FrameContext ctx) {
            if (stopping) {
                cleanupGlOnRenderThread();
                return;
            }
            if (!armed) {
                return;
            }
            if (!ctx.rendered()) {
                stepPendingForFrame = false;
                return;
            }

            int repeat = 1;
            if (fixedClock) {
                if (!stepPendingForFrame) {
                    return;
                }
                stepPendingForFrame = false;
            } else {
                long now = System.nanoTime();
                int maxRepeat = Math.max(MAX_REALTIME_REPEAT, fps);
                if (nextSampleNanos == 0L) {
                    nextSampleNanos = now + frameIntervalNanos;
                } else if (now < nextSampleNanos) {
                    return;
                } else {
                    int rep = 1;
                    nextSampleNanos += frameIntervalNanos;
                    while (now >= nextSampleNanos && rep < maxRepeat) {
                        rep++;
                        nextSampleNanos += frameIntervalNanos;
                    }
                    if (now >= nextSampleNanos) {
                        // Resync after a pause longer than 1s so we do not flood ffmpeg with stale frames.
                        nextSampleNanos = now + frameIntervalNanos;
                    }
                    // When encoder has caught up, fold brief prior drops back into repeat to preserve wall-clock duration.
                    if (pendingRealtimeDrops > 0 && freePool.size() >= 2 && rep < maxRepeat) {
                        int recover = Math.min(pendingRealtimeDrops, maxRepeat - rep);
                        rep += recover;
                        pendingRealtimeDrops -= recover;
                    }
                    repeat = rep;
                }
            }

            try {
                captureFrameOnRenderThread(repeat);
            } catch (Throwable t) {
                failSession("OpenGL capture failed: " + t.getMessage());
                cleanupGlOnRenderThread();
                return;
            }
            if (stopping) {
                cleanupGlOnRenderThread();
                return;
            }

            if (fixedClock) {
                lastVirtualNanos = ctx.virtualTimeNanos();
                if (firstVirtualNanos < 0) firstVirtualNanos = lastVirtualNanos;
            }
            int total = capturedFrames.incrementAndGet();
            if (maxFrames > 0 && total >= maxFrames) {
                stopping = true;
                cleanupGlOnRenderThread();
                return;
            }

            // In fixed-timestep mode, optionally pace wall-clock speed to <= 1x real time so singleplayer/multiplayer
            // servers stay synchronized; when rendering is slower than 1/fps, zero sleep is added and no frame drops.
            if (fixedClock && pace) {
                long now = System.nanoTime();
                if (nextPaceDeadlineNanos == 0L) {
                    nextPaceDeadlineNanos = now + frameIntervalNanos;
                } else if (now < nextPaceDeadlineNanos) {
                    long remain = nextPaceDeadlineNanos - now;
                    // Leave 0.5ms headroom to avoid missing a VSync boundary on 60Hz displays.
                    if (remain > 500_000L) {
                        LockSupport.parkNanos(remain - 500_000L);
                    }
                    nextPaceDeadlineNanos += frameIntervalNanos;
                } else {
                    nextPaceDeadlineNanos = now + frameIntervalNanos;
                }
            }
        }

        private void captureFrameOnRenderThread(int repeat) throws Exception {
            if (!glInitialized) {
                initGlResources();
                glInitialized = true;
            }

            // Save every GL state we touch so Minecraft's render pipeline never sees stale bindings.
            int prevReadFbo = gl.getInteger(GL_READ_FRAMEBUFFER_BINDING);
            int prevDrawFbo = gl.getInteger(GL_DRAW_FRAMEBUFFER_BINDING);
            int prevReadBuf = gl.getInteger(GL_READ_BUFFER);
            int prevPbo = gl.getInteger(GL_PIXEL_PACK_BUFFER_BINDING);
            int prevAlign = gl.getInteger(GL_PACK_ALIGNMENT);
            int prevRowLen = gl.getInteger(GL_PACK_ROW_LENGTH);
            int prevSkipPix = gl.getInteger(GL_PACK_SKIP_PIXELS);
            int prevSkipRows = gl.getInteger(GL_PACK_SKIP_ROWS);
            boolean scissorChanged = false;
            boolean srgbChanged = false;
            boolean usedReadFbo = false;
            int prevTex2D = -1;

            try {
                // 1. Drain the oldest PBO in this ring slot (issued PBO_COUNT frames ago).
                int slot = writeCursor;
                if (pboPending[slot]) {
                    drainPboSlot(slot);
                    pboPending[slot] = false;
                    if (stopping) {
                        return;
                    }
                }

                // 2. Resolve the current main render target (handles 1.21.5+ GpuTexture, <=1.21.4 FBO, and resizes).
                SourceSurface src = resolveSourceSurface();
                usedReadFbo = (readFbo != 0 && src.fboId == readFbo);
                int targetReadFbo = src.fboId;
                int targetReadBuf = src.fboId == 0 ? GL_BACK : GL_COLOR_ATTACHMENT0;

                // 3. If source size differs from fixed output size (Retina downscale, odd dimensions, or live resize),
                //    GPU-blit full framebuffer to our fixed-size scaleFbo with linear filtering.
                if (src.width != outW || src.height != outH) {
                    if (scaleFbo == 0) {
                        prevTex2D = gl.getInteger(GL_TEXTURE_BINDING_2D);
                        createScaleFbo();
                    }
                    if (gl.isEnabled(GL_SCISSOR_TEST)) {
                        gl.disable(GL_SCISSOR_TEST);
                        scissorChanged = true;
                    }
                    if (gl.isEnabled(GL_FRAMEBUFFER_SRGB)) {
                        gl.disable(GL_FRAMEBUFFER_SRGB);
                        srgbChanged = true;
                    }
                    gl.bindFramebuffer(GL_READ_FRAMEBUFFER, src.fboId);
                    gl.readBuffer(targetReadBuf);
                    gl.bindFramebuffer(GL_DRAW_FRAMEBUFFER, scaleFbo);
                    gl.blitFramebuffer(0, 0, src.width, src.height, 0, 0, outW, outH, GL_COLOR_BUFFER_BIT, GL_LINEAR);
                    targetReadFbo = scaleFbo;
                    targetReadBuf = GL_COLOR_ATTACHMENT0;
                }

                // 4. Issue asynchronous GPU -> PBO DMA readback (returns immediately).
                gl.bindFramebuffer(GL_READ_FRAMEBUFFER, targetReadFbo);
                gl.readBuffer(targetReadBuf);
                gl.pixelStorei(GL_PACK_ALIGNMENT, 4);
                gl.pixelStorei(GL_PACK_ROW_LENGTH, 0);
                gl.pixelStorei(GL_PACK_SKIP_PIXELS, 0);
                gl.pixelStorei(GL_PACK_SKIP_ROWS, 0);
                gl.bindBuffer(GL_PIXEL_PACK_BUFFER, pboIds[slot]);
                gl.readPixelsPbo(0, 0, outW, outH, GL_RGBA, GL_UNSIGNED_BYTE, 0L);

                pboPending[slot] = true;
                pboRepeat[slot] = repeat;
                writeCursor = (slot + 1) % PBO_COUNT;
            } finally {
                if (usedReadFbo && readFbo != 0) {
                    // Detach color texture so readFbo never pins a deleted texture or reads a stale reused GL texture ID.
                    gl.bindFramebuffer(GL_READ_FRAMEBUFFER, readFbo);
                    gl.framebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
                }
                if (prevTex2D >= 0) {
                    gl.bindTexture(GL_TEXTURE_2D, prevTex2D);
                }
                if (scissorChanged) {
                    gl.enable(GL_SCISSOR_TEST);
                }
                if (srgbChanged) {
                    gl.enable(GL_FRAMEBUFFER_SRGB);
                }
                gl.bindBuffer(GL_PIXEL_PACK_BUFFER, prevPbo);
                gl.pixelStorei(GL_PACK_ALIGNMENT, prevAlign);
                gl.pixelStorei(GL_PACK_ROW_LENGTH, prevRowLen);
                gl.pixelStorei(GL_PACK_SKIP_PIXELS, prevSkipPix);
                gl.pixelStorei(GL_PACK_SKIP_ROWS, prevSkipRows);
                gl.bindFramebuffer(GL_READ_FRAMEBUFFER, prevReadFbo);
                gl.bindFramebuffer(GL_DRAW_FRAMEBUFFER, prevDrawFbo);
                gl.readBuffer(prevReadBuf);
            }
        }

        private void initGlResources() throws Exception {
            int prevPbo = gl.getInteger(GL_PIXEL_PACK_BUFFER_BINDING);
            try {
                int slots = maxFrames > 0 ? Math.min(maxFrames, PBO_COUNT) : PBO_COUNT;
                for (int i = 0; i < slots; i++) {
                    pboIds[i] = gl.genBuffers();
                    gl.bindBuffer(GL_PIXEL_PACK_BUFFER, pboIds[i]);
                    gl.bufferData(GL_PIXEL_PACK_BUFFER, frameBytes, GL_STREAM_READ);
                }
            } finally {
                gl.bindBuffer(GL_PIXEL_PACK_BUFFER, prevPbo);
            }
        }

        private void createScaleFbo() throws Exception {
            scaleTex = gl.genTextures();
            gl.bindTexture(GL_TEXTURE_2D, scaleTex);
            gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            gl.texImage2DNull(GL_TEXTURE_2D, 0, GL_RGBA8, outW, outH, 0, GL_RGBA, GL_UNSIGNED_BYTE);
            scaleFbo = gl.genFramebuffers();
            gl.bindFramebuffer(GL_DRAW_FRAMEBUFFER, scaleFbo);
            gl.framebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, scaleTex, 0);
        }

        private SourceSurface resolveSourceSurface() throws Exception {
            Object target = Hooks.mainRenderTarget(game, mc);
            if (target != null) {
                int w = Ref.intValue(game.optGet(target, "width"), initialFbW);
                int h = Ref.intValue(game.optGet(target, "height"), initialFbH);
                // 1.21.5+ (Blaze3D GpuTexture / GlTexture)
                Object colorTex = game.optCall(target, "getColorTexture");
                if (colorTex == null) {
                    colorTex = game.optGet(target, "colorTexture");
                }
                if (colorTex != null) {
                    Object idObj = game.optCall(colorTex, "glId");
                    if (idObj == null) {
                        idObj = game.optGet(colorTex, "id");
                    }
                    int texId = Ref.intValue(idObj, 0);
                    if (texId > 0) {
                        if (readFbo == 0) {
                            readFbo = gl.genFramebuffers();
                        }
                        gl.bindFramebuffer(GL_READ_FRAMEBUFFER, readFbo);
                        gl.framebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texId, 0);
                        return new SourceSurface(readFbo, w, h);
                    }
                }
                // 1.16 - 1.21.4: RenderTarget.frameBufferId
                int fboId = Ref.intValue(game.optGet(target, "frameBufferId"), 0);
                if (fboId > 0) {
                    return new SourceSurface(fboId, w, h);
                }
                int colorTexId = Ref.intValue(game.optCall(target, "getColorTextureId"), 0);
                if (colorTexId > 0) {
                    if (readFbo == 0) {
                        readFbo = gl.genFramebuffers();
                    }
                    gl.bindFramebuffer(GL_READ_FRAMEBUFFER, readFbo);
                    gl.framebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, colorTexId, 0);
                    return new SourceSurface(readFbo, w, h);
                }
            }
            Object win = game.optCall(mc, "getWindow");
            int w = win == null ? initialFbW : Ref.intValue(game.optCall(win, "getWidth"), initialFbW);
            int h = win == null ? initialFbH : Ref.intValue(game.optCall(win, "getHeight"), initialFbH);
            return new SourceSurface(0, w, h);
        }

        private void failSession(String reason) {
            if (error == null) {
                error = reason;
            }
            System.err.println("[calcite-probe] " + reason);
            stopping = true;
        }

        private void recordRealtimeDrop(int count) {
            droppedFrames.addAndGet(count);
            int cap = Math.max(MAX_REALTIME_REPEAT, fps);
            pendingRealtimeDrops = Math.min(cap, pendingRealtimeDrops + count);
        }

        private void drainPboSlot(int slot) throws Exception {
            if (writerExited) {
                if (fixedClock && error == null) {
                    failSession("Frame writer exited unexpectedly during fixed-timestep recording");
                }
                return;
            }
            int slotRepeat = Math.max(1, pboRepeat[slot]);
            byte[] dst = null;
            if (fixedClock) {
                // Fixed timestep: apply bounded backpressure; fail loudly rather than silently dropping frames or OOMing.
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
                while (dst == null && !writerExited && System.nanoTime() < deadline) {
                    dst = freePool.poll(50, TimeUnit.MILLISECONDS);
                }
                if (writerExited) {
                    if (error == null) {
                        failSession("Frame writer exited unexpectedly during fixed-timestep recording");
                    }
                    return;
                }
                if (dst == null) {
                    failSession("Fixed-timestep encoder backpressure timed out waiting for free frame buffer");
                    return;
                }
            } else {
                // Realtime: never stall the render thread waiting on encoder pool.
                dst = freePool.poll();
                if (dst == null) {
                    recordRealtimeDrop(slotRepeat);
                    return;
                }
            }

            gl.bindBuffer(GL_PIXEL_PACK_BUFFER, pboIds[slot]);
            ByteBuffer mapped = gl.mapBuffer(GL_PIXEL_PACK_BUFFER, GL_READ_ONLY);
            boolean copied = false;
            if (mapped != null) {
                try {
                    mapped.position(0);
                    mapped.get(dst, 0, frameBytes);
                    copied = true;
                } finally {
                    gl.unmapBuffer(GL_PIXEL_PACK_BUFFER);
                }
            }
            if (!copied) {
                freePool.offer(dst);
                if (fixedClock) {
                    failSession("glMapBuffer returned null during fixed-timestep recording");
                } else {
                    recordRealtimeDrop(slotRepeat);
                }
                return;
            }

            FramePacket packet = new FramePacket(dst, slotRepeat);
            if (fixedClock) {
                boolean queued = false;
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
                while (!queued && !writerExited && System.nanoTime() < deadline) {
                    queued = writeQueue.offer(packet, 50, TimeUnit.MILLISECONDS);
                }
                if (!queued) {
                    freePool.offer(dst);
                    failSession("Fixed-timestep encoder backpressure timed out waiting for write queue");
                }
            } else if (!writeQueue.offer(packet)) {
                freePool.offer(dst);
                recordRealtimeDrop(packet.repeat);
            }
        }

        /** Flushes remaining PBO slots in FIFO order, releases all GL objects, restores clock, and signals EOF. */
        private void cleanupGlOnRenderThread() {
            if (glCleaned) {
                return;
            }
            glCleaned = true;
            closeHandles();
            if (glInitialized) {
                int prevPbo = 0;
                try {
                    prevPbo = gl.getInteger(GL_PIXEL_PACK_BUFFER_BINDING);
                    // Drain remaining PBOs in FIFO order starting from the oldest slot (writeCursor) unless already failed.
                    if (error == null) {
                        for (int i = 0; i < PBO_COUNT; i++) {
                            int s = (writeCursor + i) % PBO_COUNT;
                            if (pboPending[s]) {
                                drainPboSlot(s);
                                pboPending[s] = false;
                                if (error != null) {
                                    break;
                                }
                            }
                        }
                    }
                } catch (Throwable t) {
                    if (error == null) {
                        error = "PBO flush failed: " + t.getMessage();
                    }
                } finally {
                    try {
                        gl.bindBuffer(GL_PIXEL_PACK_BUFFER, prevPbo);
                        for (int i = 0; i < PBO_COUNT; i++) {
                            if (pboIds[i] != 0) {
                                gl.deleteBuffers(pboIds[i]);
                                pboIds[i] = 0;
                            }
                        }
                        if (readFbo != 0) {
                            gl.deleteFramebuffers(readFbo);
                            readFbo = 0;
                        }
                        if (scaleFbo != 0) {
                            gl.deleteFramebuffers(scaleFbo);
                            scaleFbo = 0;
                        }
                        if (scaleTex != 0) {
                            gl.deleteTextures(scaleTex);
                            scaleTex = 0;
                        }
                    } catch (Throwable ignored) {
                        // best effort GL cleanup
                    }
                }
            }
            signalWriterEof();
            glCleanedLatch.countDown();
        }

        private void closeHandles() {
            final AutoCloseable restore;
            synchronized (this) {
                restore = limiter;
                limiter = null;
                detachHooks();
            }
            // Never wait for the render thread with the cleanup monitor held.
            if (restore != null) {
                try {
                    game.onGameThread(() -> { restore.close(); return null; }, Game.TIMEOUT_MS);
                } catch (Exception e) {
                    error = "FPS limiter restoration failed: " + e.getMessage();
                }
            }
        }

        private void detachHooks() {
            if (startHookHandle != null) {
                try {
                    startHookHandle.close();
                } catch (Exception ignored) {
                    // Hook removal is idempotent.
                }
                startHookHandle = null;
            }
            AutoCloseable ch = clockHookHandle;
            clockHookHandle = null;
            if (ch != null) {
                try {
                    ch.close();
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            AutoCloseable fh = frameHookHandle;
            frameHookHandle = null;
            if (fh != null) {
                try {
                    fh.close();
                } catch (Throwable ignored) {
                    // ignore
                }
            }
        }

        private void signalWriterEof() {
            // Setting the volatile flag guarantees runWriter observes EOF even if writeQueue is temporarily full.
            eofSignaled = true;
            if (!writerExited) {
                writeQueue.offer(EOF_PACKET);
            }
        }

        private void runWriter() {
            Socket sock = null;
            try {
                sock = serverSocket.accept();
                clientSocket = sock;
                closeQuietly(serverSocket);
                sock.setSendBufferSize(4 * 1024 * 1024);
                OutputStream out = new BufferedOutputStream(sock.getOutputStream(), 1024 * 1024);
                armed = true;

                while (true) {
                    FramePacket pkt = writeQueue.poll(50, TimeUnit.MILLISECONDS);
                    if (pkt == null) {
                        if (eofSignaled && writeQueue.isEmpty()) {
                            break;
                        }
                        continue;
                    }
                    if (pkt == EOF_PACKET) {
                        break;
                    }
                    try {
                        for (int i = 0; i < pkt.repeat; i++) {
                            out.write(pkt.pixels, 0, frameBytes);
                            writtenFrames.incrementAndGet();
                        }
                    } finally {
                        freePool.offer(pkt.pixels);
                    }
                }
                out.flush();
            } catch (Throwable t) {
                if (!aborted && error == null) {
                    error = "Frame stream failed: " + t.getMessage();
                }
                stopping = true;
            } finally {
                armed = false;
                writerExited = true;
                writeQueue.clear();
                closeQuietly(sock);
                closeQuietly(serverSocket);
                done = true;
                writerDoneLatch.countDown();
                // If this ended automatically (maxFrames reached or stream error), notify controller and record summary.
                Map<String, Object> summary = summaryMap();
                synchronized (sessionLock) {
                    if (active == this) {
                        lastCompletedSummary = summary;
                        active = null;
                    }
                }
                if (maxFrames > 0 || error != null) {
                    sink.event("record.finished", summary);
                }
            }
        }

        Map<String, Object> stopAndAwait() {
            stopping = true;
            // Ensure clock hook is released immediately even before the next frame runs.
            AutoCloseable ch = clockHookHandle;
            clockHookHandle = null;
            if (ch != null) {
                try {
                    ch.close();
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            if (!armed) {
                // ffmpeg never connected (e.g. startup failure): unblock accept() right away.
                closeQuietly(serverSocket);
            }
            // Schedule GL flush & cleanup on the render thread and wait briefly for it.
            if (!glCleaned) {
                try {
                    game.onGameThread(() -> {
                        cleanupGlOnRenderThread();
                        return null;
                    }, 5_000);
                } catch (Throwable ignored) {
                    // Render thread might have exited or paused; fall through to fallback cleanup.
                }
                try {
                    glCleanedLatch.await(2, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                if (!glCleaned) {
                    closeHandles();
                    signalWriterEof();
                }
            }
            try {
                if (!writerDoneLatch.await(15, TimeUnit.SECONDS)) {
                    if (error == null) {
                        error = "Timed out waiting for frame writer to finish";
                    }
                    closeQuietly(clientSocket);
                    closeQuietly(serverSocket);
                    writerThread.interrupt();
                    writerDoneLatch.await(1, TimeUnit.SECONDS);
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return summaryMap();
        }

        void abort() {
            aborted = true;
            stopping = true;
            closeHandles();
            closeQuietly(serverSocket);
            closeQuietly(clientSocket);
            signalWriterEof();
            done = true;
        }

        Map<String, Object> statusMap() {
            Map<String, Object> m = summaryMap();
            m.put("active", !done);
            m.put("armed", armed);
            m.put("finished", done);
            return m;
        }

        Map<String, Object> summaryMap() {
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("width", outW);
            m.put("height", outH);
            m.put("framebufferWidth", initialFbW);
            m.put("framebufferHeight", initialFbH);
            m.put("windowWidth", initialWinW);
            m.put("windowHeight", initialWinH);
            m.put("scaleFactor", scaleFactor);
            m.put("fps", fps);
            m.put("clock", fixedClock ? "fixed" : "realtime");
            if (fixedClock) {
                // Decimal strings preserve nanoseconds beyond JavaScript's safe integer range.
                m.put("firstVirtualTimeNanos", Long.toString(firstVirtualNanos));
                m.put("lastVirtualTimeNanos", Long.toString(lastVirtualNanos));
                m.put("frameStartLead", leadFrames);
                m.put("limiterChanged", limiterChanged);
            }
            m.put("capturedFrames", capturedFrames.get());
            m.put("writtenFrames", writtenFrames.get());
            m.put("droppedFrames", droppedFrames.get());
            if (error != null) {
                m.put("error", error);
            }
            return m;
        }
    }

    private static final class FramePacket {
        final byte[] pixels;
        final int repeat;

        FramePacket(byte[] pixels, int repeat) {
            this.pixels = pixels;
            this.repeat = repeat;
        }
    }

    private static final class SourceSurface {
        final int fboId;
        final int width;
        final int height;

        SourceSurface(int fboId, int width, int height) {
            this.fboId = fboId;
            this.width = width;
            this.height = height;
        }
    }

    private static void closeQuietly(java.io.Closeable c) {
        if (c != null) {
            try {
                c.close();
            } catch (Throwable ignored) {
                // ignore
            }
        }
    }

    // ---------------------------------------------------------------- LWJGL OpenGL reflective bindings

    private GlBindings resolveGl(Object mc) throws Exception {
        GlBindings b = gl;
        if (b != null) {
            return b;
        }
        ClassLoader cl = mc.getClass().getClassLoader();
        b = new GlBindings(cl);
        gl = b;
        return b;
    }

    private static final class GlBindings {
        private final Method mGetInteger;
        private final Method mIsEnabled;
        private final Method mEnable;
        private final Method mDisable;
        private final Method mPixelStorei;
        private final Method mReadBuffer;
        private final Method mReadPixelsPbo;
        private final Method mGenTextures;
        private final Method mDeleteTextures;
        private final Method mBindTexture;
        private final Method mTexParameteri;
        private final Method mTexImage2D;

        private final Method mGenBuffers;
        private final Method mDeleteBuffers;
        private final Method mBindBuffer;
        private final Method mBufferData;
        private final Method mMapBuffer;
        private final Method mUnmapBuffer;

        private final Method mGenFramebuffers;
        private final Method mDeleteFramebuffers;
        private final Method mBindFramebuffer;
        private final Method mFramebufferTexture2D;
        private final Method mBlitFramebuffer;

        GlBindings(ClassLoader cl) throws Exception {
            Class<?> gl11 = Class.forName("org.lwjgl.opengl.GL11", false, cl);
            Class<?> gl15 = Class.forName("org.lwjgl.opengl.GL15", false, cl);
            Class<?> gl30 = Class.forName("org.lwjgl.opengl.GL30", false, cl);

            mGetInteger = gl11.getMethod("glGetInteger", int.class);
            mIsEnabled = gl11.getMethod("glIsEnabled", int.class);
            mEnable = gl11.getMethod("glEnable", int.class);
            mDisable = gl11.getMethod("glDisable", int.class);
            mPixelStorei = gl11.getMethod("glPixelStorei", int.class, int.class);
            mReadBuffer = gl11.getMethod("glReadBuffer", int.class);
            mReadPixelsPbo = gl11.getMethod("glReadPixels", int.class, int.class, int.class, int.class, int.class, int.class, long.class);
            mGenTextures = gl11.getMethod("glGenTextures");
            mDeleteTextures = gl11.getMethod("glDeleteTextures", int.class);
            mBindTexture = gl11.getMethod("glBindTexture", int.class, int.class);
            mTexParameteri = gl11.getMethod("glTexParameteri", int.class, int.class, int.class);
            mTexImage2D = gl11.getMethod("glTexImage2D", int.class, int.class, int.class, int.class, int.class, int.class, int.class, int.class, ByteBuffer.class);

            mGenBuffers = gl15.getMethod("glGenBuffers");
            mDeleteBuffers = gl15.getMethod("glDeleteBuffers", int.class);
            mBindBuffer = gl15.getMethod("glBindBuffer", int.class, int.class);
            mBufferData = gl15.getMethod("glBufferData", int.class, long.class, int.class);
            mMapBuffer = gl15.getMethod("glMapBuffer", int.class, int.class);
            mUnmapBuffer = gl15.getMethod("glUnmapBuffer", int.class);

            mGenFramebuffers = gl30.getMethod("glGenFramebuffers");
            mDeleteFramebuffers = gl30.getMethod("glDeleteFramebuffers", int.class);
            mBindFramebuffer = gl30.getMethod("glBindFramebuffer", int.class, int.class);
            mFramebufferTexture2D = gl30.getMethod("glFramebufferTexture2D", int.class, int.class, int.class, int.class, int.class);
            mBlitFramebuffer = gl30.getMethod("glBlitFramebuffer",
                    int.class, int.class, int.class, int.class, int.class, int.class, int.class, int.class, int.class, int.class);
        }

        int getInteger(int pname) throws Exception { return ((Number) mGetInteger.invoke(null, pname)).intValue(); }
        boolean isEnabled(int cap) throws Exception { return Boolean.TRUE.equals(mIsEnabled.invoke(null, cap)); }
        void enable(int cap) throws Exception { mEnable.invoke(null, cap); }
        void disable(int cap) throws Exception { mDisable.invoke(null, cap); }
        void pixelStorei(int pname, int param) throws Exception { mPixelStorei.invoke(null, pname, param); }
        void readBuffer(int mode) throws Exception { mReadBuffer.invoke(null, mode); }
        void readPixelsPbo(int x, int y, int w, int h, int format, int type, long offset) throws Exception {
            mReadPixelsPbo.invoke(null, x, y, w, h, format, type, offset);
        }
        int genTextures() throws Exception { return ((Number) mGenTextures.invoke(null)).intValue(); }
        void deleteTextures(int id) throws Exception { mDeleteTextures.invoke(null, id); }
        void bindTexture(int target, int id) throws Exception { mBindTexture.invoke(null, target, id); }
        void texParameteri(int target, int pname, int param) throws Exception { mTexParameteri.invoke(null, target, pname, param); }
        void texImage2DNull(int target, int level, int internalFmt, int w, int h, int border, int fmt, int type) throws Exception {
            mTexImage2D.invoke(null, target, level, internalFmt, w, h, border, fmt, type, null);
        }

        int genBuffers() throws Exception { return ((Number) mGenBuffers.invoke(null)).intValue(); }
        void deleteBuffers(int id) throws Exception { mDeleteBuffers.invoke(null, id); }
        void bindBuffer(int target, int id) throws Exception { mBindBuffer.invoke(null, target, id); }
        void bufferData(int target, long size, int usage) throws Exception { mBufferData.invoke(null, target, size, usage); }
        ByteBuffer mapBuffer(int target, int access) throws Exception { return (ByteBuffer) mMapBuffer.invoke(null, target, access); }
        void unmapBuffer(int target) throws Exception { mUnmapBuffer.invoke(null, target); }

        int genFramebuffers() throws Exception { return ((Number) mGenFramebuffers.invoke(null)).intValue(); }
        void deleteFramebuffers(int id) throws Exception { mDeleteFramebuffers.invoke(null, id); }
        void bindFramebuffer(int target, int id) throws Exception { mBindFramebuffer.invoke(null, target, id); }
        void framebufferTexture2D(int target, int attachment, int textarget, int texture, int level) throws Exception {
            mFramebufferTexture2D.invoke(null, target, attachment, textarget, texture, level);
        }
        void blitFramebuffer(int sx0, int sy0, int sx1, int sy1, int dx0, int dy0, int dx1, int dy1, int mask, int filter) throws Exception {
            mBlitFramebuffer.invoke(null, sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter);
        }
    }
}
