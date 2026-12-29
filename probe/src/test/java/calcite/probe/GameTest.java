package calcite.probe;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Field;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Executor;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;

/** The reflective accessors of {@link Game}, against plain objects with the game's member names. */
class GameTest {

    /** Newer versions: rotation getters. */
    public static final class Getters {
        public float getYRot() {
            return 90f;
        }

        public float getXRot() {
            return -30f;
        }
    }

    /** Older versions: public rotation fields only. */
    public static final class Fields {
        public float yRot = 45f;
        public float xRot = 10f;
    }

    public static final class State {
        private final boolean air;

        State(boolean air) {
            this.air = air;
        }

        public boolean isAir() {
            return air;
        }
    }

    public static final class Menu {
        public int containerId = 3;
    }

    private final Game game = new Game(new Ref(Mappings.identity(), GameTest.class.getClassLoader()), true);

    static final class Client implements Executor {
        final Thread renderThread = Thread.currentThread();
        final BlockingQueue<Runnable> tasks = new LinkedBlockingQueue<Runnable>();
        Object level = new Object();
        Object player = new Object();
        Object screen;
        Object overlay;
        boolean noRender;
        int selected;

        public boolean isSameThread() {
            return Thread.currentThread() == renderThread;
        }

        public int getPendingTasksCount() {
            return tasks.size();
        }

        @Override
        public void execute(Runnable task) {
            tasks.add(task);
        }
    }

    public static final class Tracker {
        public int framerateLimit = 30;
        public Tracker getFramerateLimitTracker() { return this; }
        public void setFramerateLimit(int value) { framerateLimit = value; }
    }

    @Test
    void offlineLimiterRestoresOnlyItsOwnChange() throws Exception {
        Tracker tracker = new Tracker();
        try (AutoCloseable restore = game.unlimitFrames(tracker)) {
            assertNotNull(restore);
            assertEquals(260, tracker.framerateLimit);
        }
        assertEquals(30, tracker.framerateLimit);
        try (AutoCloseable restore = game.unlimitFrames(tracker)) {
            assertNotNull(restore);
            tracker.setFramerateLimit(120);
        }
        assertEquals(120, tracker.framerateLimit);
        assertNull(game.unlimitFrames(new Object()));
    }

    private Client attachClient() throws Exception {
        Client mc = new Client();
        Field instance = Game.class.getDeclaredField("minecraft");
        instance.setAccessible(true);
        instance.set(game, mc);
        return mc;
    }

    @Test
    void headlessIdleRestoresDrawingForLoadingAndFrameObservers() throws Exception {
        Client mc = attachClient();
        Hooks hooks = new Hooks("default");
        hooks.attachGame(game, new Ref(Mappings.identity(), getClass().getClassLoader()));
        hooks.handleFrameStart(mc, true);
        assertFalse(mc.noRender, "headless alone must not change frame semantics");
        hooks.enableHeadlessIdle(new Controls(game, pump -> null));
        hooks.handleFrameStart(mc, true);
        assertTrue(mc.noRender);
        assertFalse(hooks.isLastFrameRendered());
        mc.overlay = new Object();
        hooks.handleFrameStart(mc, true);
        assertFalse(mc.noRender, "the resource-loading overlay must be drawn");
        mc.overlay = null;
        mc.screen = new Object();
        hooks.handleFrameStart(mc, true);
        assertFalse(mc.noRender);
        mc.screen = null;
        hooks.handleFrameStart(mc, true);
        assertTrue(mc.noRender);
        AutoCloseable observer = hooks.onFrame(ctx -> {});
        hooks.handleFrameStart(mc, true);
        assertFalse(mc.noRender);
        assertTrue(hooks.isLastFrameRendered());
        observer.close();
        mc.noRender = true;
        mc.level = null;
        hooks.handleFrameStart(mc, true);
        assertTrue(mc.noRender, "must leave an external noRender alone");
    }

    @Test
    void headlessSnapshotCannotOvertakeQueuedActionDuringFrameWait() throws Exception {
        Client mc = attachClient();
        mc.execute(() -> mc.selected = 1);
        FutureTask<Integer> read = new FutureTask<Integer>(() -> game.readOnGameThread(() -> mc.selected, 2000));
        game.waitForReads(0.001);
        new Thread(read).start();
        game.waitForReads(0.05);
        mc.tasks.remove().run();
        Runnable snapshot = mc.tasks.poll(1, TimeUnit.SECONDS);
        assertNotNull(snapshot, "snapshot must be queued behind the action");
        snapshot.run();
        assertEquals(1, read.get(1, TimeUnit.SECONDS));
    }

    @Test
    void rotationPrefersGettersAndFallsBackToFields() {
        assertEquals(90.0, game.yaw(new Getters()));
        assertEquals(-30.0, game.pitch(new Getters()));
        assertEquals(45.0, game.yaw(new Fields()));
        assertEquals(10.0, game.pitch(new Fields()));
        assertNull(game.yaw(new Object()));
    }

    @Test
    void blockAndMenuAccessors() {
        assertTrue(game.isAir(new State(true)));
        assertFalse(game.isAir(new State(false)));
        assertFalse(game.isAir(new Object()));
        assertEquals(3, game.containerId(new Menu()));
    }
}
