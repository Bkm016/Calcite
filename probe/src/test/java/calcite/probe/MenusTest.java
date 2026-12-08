package calcite.probe;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.junit.jupiter.api.Test;

/** Unit tests for {@link Menus#components(Object)} against plain objects mirroring 1.21.11 member names. */
class MenusTest {

    public static final class FakeSwingType {
        private final String name;

        FakeSwingType(String name) {
            this.name = name;
        }

        public String getSerializedName() {
            return name;
        }
    }

    public static final class FakeSwingAnimation {
        private final FakeSwingType type;
        private final int duration;

        FakeSwingAnimation(String type, int duration) {
            this.type = new FakeSwingType(type);
            this.duration = duration;
        }

        public FakeSwingType type() {
            return type;
        }

        public int duration() {
            return duration;
        }
    }

    public static final class FakePatch {
        private final Map<Object, Optional<Object>> entries;

        FakePatch(Map<Object, Optional<Object>> entries) {
            this.entries = entries;
        }

        public Set<Map.Entry<Object, Optional<Object>>> entrySet() {
            return entries.entrySet();
        }
    }

    public static final class FakeStack {
        private final boolean empty;
        private final FakeSwingAnimation swingAnimation;
        private final FakePatch patch;

        FakeStack(boolean empty, FakeSwingAnimation swingAnimation, FakePatch patch) {
            this.empty = empty;
            this.swingAnimation = swingAnimation;
            this.patch = patch;
        }

        public boolean isEmpty() {
            return empty;
        }

        public FakeSwingAnimation getSwingAnimation() {
            return swingAnimation;
        }

        public FakePatch getComponentsPatch() {
            return patch;
        }
    }

    private final Ref ref = new Ref(Mappings.identity(), MenusTest.class.getClassLoader());
    private final Game game = new Game(ref, true);
    private final World world = new World(game, ref);
    private final Menus menus = new Menus(game, ref, world);

    @Test
    @SuppressWarnings("unchecked")
    void componentsReadsSwingAnimationAndPatchKeys() {
        Map<Object, Optional<Object>> patchMap = new LinkedHashMap<Object, Optional<Object>>();
        patchMap.put("minecraft:swing_animation", Optional.<Object>of("none"));
        patchMap.put("minecraft:blocks_attacks", Optional.empty());
        FakeStack stack = new FakeStack(false, new FakeSwingAnimation("none", 6), new FakePatch(patchMap));

        Map<String, Object> comps = menus.components(stack);
        Map<String, Object> sa = (Map<String, Object>) comps.get("swingAnimation");
        assertEquals("none", sa.get("type"));
        assertEquals(6, sa.get("duration"));
        List<String> keys = (List<String>) comps.get("patchKeys");
        assertEquals(Arrays.asList("!minecraft:blocks_attacks", "minecraft:swing_animation"), keys);
    }

    @Test
    void componentsReturnsNullForEmptyOrPlainStack() {
        assertNull(menus.components(new FakeStack(true, new FakeSwingAnimation("whack", 6), new FakePatch(Collections.<Object, Optional<Object>>emptyMap()))));
        assertNull(menus.components(new Object()));
    }
}
