package calcite.probe;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;

import java.io.StringReader;
import java.util.Map;

import org.junit.jupiter.api.Test;

/** Verifies cross-version GPU/OpenGL renderer detection in {@link Status#graphics(Object)}. */
class StatusGraphicsTest {

    public static final class FakeDevice {
        public String getRenderer() {
            return "NVIDIA GeForce RTX 5090 D/PCIe/SSE2";
        }

        public String getVendor() {
            return "NVIDIA Corporation";
        }

        public String getVersion() {
            return "4.6.0 NVIDIA 595.99.02";
        }

        public String getBackendName() {
            return "OpenGL";
        }
    }

    public static final class FakeRenderSystem {
        public static Object getDevice() {
            return new FakeDevice();
        }
    }

    public static final class FakeDeviceInfo {
        public String name() {
            return "AMD Radeon RX 7900 XTX";
        }

        public String vendor() {
            return "AMD";
        }

        public String driverInfo() {
            return "Mesa 25.0.0";
        }

        public String backend() {
            return "Vulkan";
        }
    }

    public static final class FakeDeviceInfoVulkanNoVersion {
        public String name() {
            return "NVIDIA GeForce RTX 5090 D";
        }

        public String vendor() {
            return "NVIDIA";
        }

        public String backend() {
            return "Vulkan";
        }
    }

    public static final class FakeDevice26 {
        public Object getDeviceInfo() {
            return new FakeDeviceInfo();
        }
    }

    public static final class FakeRenderSystem26 {
        public static Object getDevice() {
            return new FakeDevice26();
        }
    }

    public static final class FakeDeviceVulkanOnly {
        public Object getDeviceInfo() {
            return new FakeDeviceInfoVulkanNoVersion();
        }
    }

    public static final class FakeRenderSystemVulkanOnly {
        public static Object getDevice() {
            return new FakeDeviceVulkanOnly();
        }
    }

    public static final class ExplodingGlUtil {
        public static String getRenderer() {
            throw new AssertionError("GlUtil must not be called for a Vulkan backend");
        }
    }

    public static final class FakeGlUtil {
        public static String getRenderer() {
            return "Mesa Intel(R) Iris(R) Xe Graphics";
        }

        public static String getVendor() {
            return "Intel";
        }

        public static String getOpenGLVersion() {
            return "4.6 (Core Profile) Mesa 24.2.8";
        }
    }

    @Test
    void readsBlaze3dGpuDeviceAndCachesResult() throws Exception {
        String map = "com.mojang.blaze3d.systems.RenderSystem -> " + FakeRenderSystem.class.getName() + ":\n"
                + "    java.lang.Object getDevice() -> getDevice\n";
        Ref ref = new Ref(Mappings.parse(new StringReader(map)), StatusGraphicsTest.class.getClassLoader());
        Status status = new Status(new Game(ref, false), ref);

        Map<String, Object> first = status.graphics(new Object());
        assertNotNull(first);
        assertEquals("NVIDIA GeForce RTX 5090 D/PCIe/SSE2", first.get("renderer"));
        assertEquals("NVIDIA Corporation", first.get("vendor"));
        assertEquals("4.6.0 NVIDIA 595.99.02", first.get("version"));
        assertEquals("OpenGL", first.get("backend"));
        assertSame(first, status.graphics(new Object()));
        assertSame(first, status.cachedGraphics());
    }

    @Test
    void readsBlaze3d26DeviceInfoRecord() throws Exception {
        String map = "com.mojang.blaze3d.systems.RenderSystem -> " + FakeRenderSystem26.class.getName() + ":\n"
                + "    java.lang.Object getDevice() -> getDevice\n";
        Ref ref = new Ref(Mappings.parse(new StringReader(map)), StatusGraphicsTest.class.getClassLoader());
        Status status = new Status(new Game(ref, false), ref);

        Map<String, Object> gfx = status.graphics(new Object());
        assertNotNull(gfx);
        assertEquals("AMD Radeon RX 7900 XTX", gfx.get("renderer"));
        assertEquals("AMD", gfx.get("vendor"));
        assertEquals("Mesa 25.0.0", gfx.get("version"));
        assertEquals("Vulkan", gfx.get("backend"));
    }

    @Test
    void doesNotFallbackToOpenGlWhenBackendIsVulkan() throws Exception {
        String map = "com.mojang.blaze3d.systems.RenderSystem -> " + FakeRenderSystemVulkanOnly.class.getName() + ":\n"
                + "    java.lang.Object getDevice() -> getDevice\n"
                + "com.mojang.blaze3d.platform.GlUtil -> " + ExplodingGlUtil.class.getName() + ":\n"
                + "    java.lang.String getRenderer() -> getRenderer\n";
        Ref ref = new Ref(Mappings.parse(new StringReader(map)), StatusGraphicsTest.class.getClassLoader());
        Status status = new Status(new Game(ref, false), ref);

        Map<String, Object> gfx = status.graphics(new Object());
        assertNotNull(gfx);
        assertEquals("NVIDIA GeForce RTX 5090 D", gfx.get("renderer"));
        assertEquals("NVIDIA", gfx.get("vendor"));
        assertEquals("Vulkan", gfx.get("backend"));
        assertNull(gfx.get("version"));
    }

    @Test
    void fallsBackToLegacyGlUtil() throws Exception {
        String map = "com.mojang.blaze3d.platform.GlUtil -> " + FakeGlUtil.class.getName() + ":\n"
                + "    java.lang.String getRenderer() -> getRenderer\n"
                + "    java.lang.String getVendor() -> getVendor\n"
                + "    java.lang.String getOpenGLVersion() -> getOpenGLVersion\n";
        Ref ref = new Ref(Mappings.parse(new StringReader(map)), StatusGraphicsTest.class.getClassLoader());
        Status status = new Status(new Game(ref, false), ref);

        Map<String, Object> gfx = status.graphics(new Object());
        assertNotNull(gfx);
        assertEquals("Mesa Intel(R) Iris(R) Xe Graphics", gfx.get("renderer"));
        assertEquals("Intel", gfx.get("vendor"));
        assertEquals("4.6 (Core Profile) Mesa 24.2.8", gfx.get("version"));
        assertEquals("OpenGL", gfx.get("backend"));
    }

    @Test
    void returnsNullWhenNoGraphicsApiIsPresent() {
        Ref ref = new Ref(Mappings.identity(), StatusGraphicsTest.class.getClassLoader());
        Status status = new Status(new Game(ref, false), ref);
        assertNull(status.graphics(new Object()));
        assertNull(status.cachedGraphics());
    }
}
