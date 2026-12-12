package calcite.probe;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Client and player state, and the entities the client knows about. */
final class Status implements Ops.Module {

    private static final int GL_VENDOR = 0x1F00;
    private static final int GL_RENDERER = 0x1F01;
    private static final int GL_VERSION = 0x1F02;

    private final Game game;
    private final Ref ref;
    private volatile Map<String, Object> cachedGraphics;

    Status(Game game, Ref ref) {
        this.game = game;
        this.ref = ref;
    }

    @Override
    public void register(Ops ops) {
        ops.add("state", a -> state());
        ops.add("entities", a -> {
            String type = a.str("type", null);
            if (type != null) {
                game.requireRegistered("ENTITY_TYPE", "entity type", type);
            }
            return entities(a.num("radius", 0), a.integer("limit", 0), a.flag("includeSelf", false));
        });
    }

    Map<String, Object> state() throws Exception {
        final Object mc = game.minecraft();
        if (mc == null) {
            Map<String, Object> out = new LinkedHashMap<String, Object>();
            out.put("ready", false);
            out.put("headless", game.headless());
            out.put("inGame", false);
            return out;
        }
        return game.readOnGameThread(() -> {
            Map<String, Object> s = new LinkedHashMap<String, Object>();
            s.put("ready", true);
            s.put("headless", game.headless());
            Object level = game.optGet(mc, "level");
            Object player = game.optGet(mc, "player");
            s.put("inGame", level != null && player != null);
            s.put("loading", game.optGet(mc, "overlay") != null);
            Object screen = game.screen(mc);
            s.put("screen", screen == null ? null : ref.simpleNamed(screen.getClass()));
            if (screen != null && "DisconnectedScreen".equals(ref.simpleNamed(screen.getClass()))) {
                s.put("disconnectReason", disconnectReason(screen));
            }
            Object fps = game.optGet(mc, "fps");
            if (fps instanceof Number) {
                s.put("fps", ((Number) fps).intValue());
            }
            Object noRender = game.optGet(mc, "noRender");
            if (noRender instanceof Boolean) {
                s.put("noRender", noRender);
            }
            if (!game.headless()) {
                Map<String, Object> graphics = graphics(mc);
                if (graphics != null) {
                    s.put("graphics", graphics);
                }
            }
            if (player != null) {
                s.put("player", player(mc, player, level));
            }
            return s;
        }, Game.TIMEOUT_MS);
    }

    /** Cached graphics info once read on the render thread, or null if not yet available. */
    Map<String, Object> cachedGraphics() {
        return cachedGraphics;
    }

    /**
     * Reads the active GL_RENDERER / GL_VENDOR / GL_VERSION and graphics backend on the render thread.
     * Supports Blaze3D GpuDevice (1.21.5+ / 26.x), GlUtil (1.17-1.21.4), and LWJGL GL11 (1.14.4+ fallback).
     */
    Map<String, Object> graphics(Object mc) {
        Map<String, Object> cached = cachedGraphics;
        if (cached != null) {
            return cached;
        }
        Map<String, Object> info = new LinkedHashMap<String, Object>();
        readBlaze3dDevice(info);
        // Never touch OpenGL / GL11 when Blaze3D already identified a non-OpenGL backend (e.g. Vulkan on 26.2+).
        boolean nonOpenGl = isNonOpenGlBackend(info.get("backend"));
        if (!nonOpenGl && (!info.containsKey("renderer") || !info.containsKey("vendor") || !info.containsKey("version"))) {
            readGlUtil(info);
        }
        if (!nonOpenGl && (!info.containsKey("renderer") || !info.containsKey("vendor") || !info.containsKey("version"))) {
            ClassLoader loader = mc != null ? mc.getClass().getClassLoader() : Thread.currentThread().getContextClassLoader();
            readLwjglGl11(info, loader);
        }
        if (!info.containsKey("renderer") && !info.containsKey("vendor")) {
            return null;
        }
        Map<String, Object> frozen = Collections.unmodifiableMap(info);
        cachedGraphics = frozen;
        return frozen;
    }

    private static boolean isNonOpenGlBackend(Object backend) {
        if (!(backend instanceof String)) {
            return false;
        }
        String b = ((String) backend).trim();
        return !b.isEmpty() && !b.toLowerCase(java.util.Locale.ROOT).contains("opengl");
    }

    private void readBlaze3dDevice(Map<String, Object> out) {
        Class<?> rs = ref.cls("com.mojang.blaze3d.systems.RenderSystem");
        if (rs == null) {
            return;
        }
        Object device = optStaticCall(rs, "getDevice");
        if (device == null) {
            return;
        }
        putIfPresent(out, "renderer", firstNonBlank(device, "getRenderer", "renderer"));
        putIfPresent(out, "vendor", firstNonBlank(device, "getVendor", "vendor"));
        putIfPresent(out, "version", firstNonBlank(device, "getVersion", "version", "getDriverInfo", "driverInfo"));
        putIfPresent(out, "backend", firstNonBlank(device, "getBackendName", "backendName", "getBackend"));

        Object details = game.optCall(device, "getDeviceInfo");
        if (details == null) {
            details = game.optCall(device, "deviceInfo");
        }
        if (details != null) {
            putIfPresent(out, "renderer", firstNonBlank(details, "renderer", "name", "deviceName", "getRenderer"));
            putIfPresent(out, "vendor", firstNonBlank(details, "vendor", "vendorName", "getVendor"));
            // Minecraft 26.2+ stores the driver/version string in DeviceInfo#driverInfo().
            putIfPresent(out, "version", firstNonBlank(details, "driverInfo", "version", "driverVersion", "getVersion"));
            putIfPresent(out, "backend", firstNonBlank(details, "backend", "backendName", "getBackendName"));
        }
    }

    private void readGlUtil(Map<String, Object> out) {
        Class<?> glUtil = ref.cls("com.mojang.blaze3d.platform.GlUtil");
        if (glUtil == null) {
            return;
        }
        putIfPresent(out, "renderer", cleanString(optStaticCall(glUtil, "getRenderer")));
        putIfPresent(out, "vendor", cleanString(optStaticCall(glUtil, "getVendor")));
        putIfPresent(out, "version", cleanString(optStaticCall(glUtil, "getOpenGLVersion")));
        if (out.containsKey("renderer") || out.containsKey("vendor")) {
            putIfPresent(out, "backend", "OpenGL");
        }
    }

    private void readLwjglGl11(Map<String, Object> out, ClassLoader loader) {
        if (!hasCurrentLwjglOpenGlContext(loader)) {
            return;
        }
        try {
            Class<?> gl11 = Class.forName("org.lwjgl.opengl.GL11", false, loader);
            Method glGetString = gl11.getMethod("glGetString", int.class);
            String renderer = cleanString(glGetString.invoke(null, GL_RENDERER));
            String vendor = cleanString(glGetString.invoke(null, GL_VENDOR));
            String version = cleanString(glGetString.invoke(null, GL_VERSION));
            putIfPresent(out, "renderer", renderer);
            putIfPresent(out, "vendor", vendor);
            putIfPresent(out, "version", version);
            if (renderer != null || vendor != null) {
                putIfPresent(out, "backend", "OpenGL");
            }
        } catch (Throwable ignored) {
            // LWJGL OpenGL not active (e.g. headless or not yet initialized)
        }
    }

    /**
     * Checks that the current thread has an initialized LWJGL OpenGL capabilities table before calling
     * {@code GL11.glGetString}. Without capabilities, LWJGL 3's native binding invokes JNI {@code FatalError()}
     * which aborts the JVM and cannot be caught in Java.
     */
    private static boolean hasCurrentLwjglOpenGlContext(ClassLoader loader) {
        try {
            Class<?> gl = Class.forName("org.lwjgl.opengl.GL", false, loader);
            Method getCapabilities = gl.getMethod("getCapabilities");
            return getCapabilities.invoke(null) != null;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private Object optStaticCall(Class<?> owner, String methodName) {
        try {
            Method m = ref.method(owner, methodName, 0);
            return m == null ? null : m.invoke(null);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private String firstNonBlank(Object target, String... methods) {
        for (String name : methods) {
            String v = cleanString(game.optCall(target, name));
            if (v != null) {
                return v;
            }
        }
        return null;
    }

    private static void putIfPresent(Map<String, Object> out, String key, String value) {
        if (value != null && !out.containsKey(key)) {
            out.put(key, value);
        }
    }

    private static String cleanString(Object v) {
        if (v == null) {
            return null;
        }
        String s = v.toString().trim();
        if (s.isEmpty() || "<unknown>".equalsIgnoreCase(s)) {
            return null;
        }
        return s;
    }

    private Map<String, Object> player(Object mc, Object player, Object level) {
        Map<String, Object> p = new LinkedHashMap<String, Object>();
        p.put("id", game.optCall(player, "getId"));
        Object uuid = game.optCall(player, "getUUID");
        p.put("uuid", uuid == null ? null : uuid.toString());
        p.put("name", game.text(game.optCall(player, "getName")));
        double[] pos = game.position(player);
        if (pos != null) {
            p.put("x", pos[0]);
            p.put("y", pos[1]);
            p.put("z", pos[2]);
        }
        p.put("yaw", game.yaw(player));
        p.put("pitch", game.pitch(player));
        double[] velocity = game.velocity(player);
        if (velocity != null) {
            p.put("vx", velocity[0]);
            p.put("vy", velocity[1]);
            p.put("vz", velocity[2]);
        }
        p.put("onGround", game.onGround(player));
        Object inWater = game.optCall(player, "isInWater");
        if (inWater instanceof Boolean) {
            p.put("inWater", inWater);
        }
        double health = game.health(player);
        if (health >= 0) {
            p.put("health", health);
        }
        Object food = game.optCall(game.optCall(player, "getFoodData"), "getFoodLevel");
        if (food instanceof Number) {
            p.put("food", ((Number) food).intValue());
        }
        Object mode = game.optCall(game.optCall(game.optGet(mc, "gameMode"), "getPlayerMode"), "getName");
        if (mode != null) {
            p.put("gameMode", mode.toString());
        }
        p.put("dimension", game.dimension(level));
        Map<String, Object> swing = swing(player);
        if (swing != null) {
            p.put("swing", swing);
        }
        return p;
    }

    /** Current hand-swing animation state on the client player, for diagnosing swing / third-person sync. */
    private Map<String, Object> swing(Object player) {
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        Object swinging = game.optGet(player, "swinging");
        if (swinging instanceof Boolean) {
            out.put("swinging", swinging);
        }
        Object swingTime = game.optGet(player, "swingTime");
        if (swingTime instanceof Number) {
            out.put("swingTime", ((Number) swingTime).intValue());
        }
        Object duration = game.optCall(player, "getCurrentSwingDuration");
        if (duration instanceof Number) {
            out.put("duration", ((Number) duration).intValue());
        }
        Object attackAnim = game.optGet(player, "attackAnim");
        if (attackAnim instanceof Number) {
            out.put("attackAnim", ((Number) attackAnim).doubleValue());
        }
        Object mainHand = game.optCall(player, "getMainHandItem");
        if (mainHand != null) {
            Object anim = game.optCall(mainHand, "getSwingAnimation");
            Object type = anim == null ? null : game.optCall(anim, "type");
            if (type != null) {
                Object name = game.optCall(type, "getSerializedName");
                out.put("animationType", name != null ? name.toString() : ref.enumName(type).toLowerCase(java.util.Locale.ROOT));
            }
        }
        return out.isEmpty() ? null : out;
    }

    private String disconnectReason(Object screen) {
        Object details = game.optGet(screen, "details");
        Object reason = details == null ? null : game.optCall(details, "reason");
        if (reason == null) {
            reason = game.optGet(screen, "reason");
        }
        return reason == null ? null : game.text(reason);
    }

    /** Entities known to the client, optionally only those within {@code radius} blocks of the player. */
    List<Map<String, Object>> entities(final double radius, final int limit, final boolean includeSelf) throws Exception {
        final Object mc = game.requireMinecraft();
        return game.readOnGameThread(() -> {
            List<Map<String, Object>> out = new ArrayList<Map<String, Object>>();
            Object player = game.optGet(mc, "player");
            double[] origin = player == null ? null : game.position(player);
            Object selfId = player == null ? null : game.optCall(player, "getId");
            for (Object e : loadedEntities(mc)) {
                if (limit > 0 && out.size() >= limit) {
                    break;
                }
                if (!includeSelf && selfId != null && selfId.equals(game.optCall(e, "getId"))) {
                    continue;
                }
                double[] pos = game.position(e);
                if (radius > 0 && origin != null && pos != null && distanceSq(pos, origin) > radius * radius) {
                    continue;
                }
                out.add(game.describe(e));
            }
            return out;
        }, 10000);
    }

    /** ClientLevel#entitiesForRendering; game thread only. */
    Iterable<?> loadedEntities(Object mc) {
        Object level = game.optGet(mc, "level");
        if (level == null) {
            return new ArrayList<Object>();
        }
        Object iterable = game.optCall(level, "entitiesForRendering");
        if (!(iterable instanceof Iterable)) {
            throw new ProbeException("unsupported", "ClientLevel#entitiesForRendering is not available in this version");
        }
        return (Iterable<?>) iterable;
    }

    static double distanceSq(double[] a, double[] b) {
        double dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
        return dx * dx + dy * dy + dz * dz;
    }

    static double round(double v, int decimals) {
        double scale = Math.pow(10, decimals);
        return Math.round(v * scale) / scale;
    }
}
