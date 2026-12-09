package calcite.probe.api;

/**
 * Callback invoked on Minecraft's render thread once per frame (at frame start or after rendering before swapBuffers).
 */
public interface FrameHook {

    void onFrame(FrameContext context) throws Exception;
}
