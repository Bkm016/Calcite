package calcite.probe;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** Item stacks, the player's inventory and container menus (game thread only). */
final class Menus {

    private final Game game;
    private final Ref ref;
    private final World world;

    Menus(Game game, Ref ref, World world) {
        this.game = game;
        this.ref = ref;
        this.world = world;
    }

    // ---------------------------------------------------------------- stacks

    /** id/count/name of a stack, or null for an empty one. */
    Map<String, Object> item(Object stack) {
        String id = itemId(stack);
        if (id == null) {
            return null;
        }
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("id", id);
        m.put("count", count(stack));
        m.put("name", game.text(game.optCall(stack, "getHoverName")));
        int max = Ref.intValue(game.optCall(stack, "getMaxDamage"), 0);
        if (max > 0) {
            m.put("damage", game.optCall(stack, "getDamageValue"));
            m.put("maxDamage", max);
        }
        return m;
    }

    /** Item id of a stack, or null for an empty one. */
    String itemId(Object stack) {
        if (stack == null || Boolean.TRUE.equals(game.optCall(stack, "isEmpty"))) {
            return null;
        }
        return world.registryKey("ITEM", game.optCall(stack, "getItem"));
    }

    /**
     * The lines the client shows when hovering this stack: name, enchantments, lore, attributes, potion
     * effects and the like. 1.20.5+ takes a tooltip context, older versions only the player and a flag;
     * a version without the API returns an empty list instead of failing.
     */
    List<String> tooltip(Object mc, Object player, Object stack) {
        List<String> lines = new ArrayList<String>();
        if (itemId(stack) == null) {
            return lines;
        }
        Method lines3 = ref.method(stack.getClass(), "getTooltipLines", 3);
        Method lines2 = lines3 == null ? ref.method(stack.getClass(), "getTooltipLines", 2) : null;
        if (lines3 == null && lines2 == null) {
            return lines;
        }
        try {
            Object result = lines3 != null
                    ? lines3.invoke(stack, tooltipContext(mc), player, tooltipFlag())
                    : lines2.invoke(stack, player, tooltipFlag());
            if (result instanceof List) {
                for (Object line : (List<?>) result) {
                    String text = game.text(line);
                    if (text != null) {
                        lines.add(text);
                    }
                }
            }
        } catch (Throwable ignored) {
            // an unsupported version or a stack whose tooltip throws: report the fields we could read
        }
        return lines;
    }

    /**
     * {@code TooltipFlag.NORMAL}: everything a player sees without advanced tooltips (F3+H). Older versions
     * keep it as an enum constant of the nested TooltipFlag.Default, newer ones as a field of TooltipFlag.
     */
    private Object tooltipFlag() {
        for (String name : new String[]{"net.minecraft.world.item.TooltipFlag", "net.minecraft.world.item.TooltipFlag$Default"}) {
            Class<?> type = ref.cls(name);
            if (type == null) {
                continue;
            }
            try {
                Object flag = ref.getStatic(type, "NORMAL");
                if (flag != null) {
                    return flag;
                }
            } catch (ReflectiveOperationException ignored) {
                // try the other holder
            }
        }
        return null;
    }

    /** {@code Item.TooltipContext.EMPTY}, or a context for the client's level, or null before 1.20.5. */
    private Object tooltipContext(Object mc) {
        Class<?> type = ref.cls("net.minecraft.world.item.Item$TooltipContext");
        if (type == null) {
            return null;
        }
        try {
            Object empty = ref.getStatic(type, "EMPTY");
            if (empty != null) {
                return empty;
            }
        } catch (ReflectiveOperationException ignored) {
            // older versions of the interface only offer of(Level)
        }
        Object level = game.optGet(mc, "level");
        Method of = ref.method(type, "of", 1);
        try {
            return of != null && level != null ? of.invoke(null, level) : null;
        } catch (ReflectiveOperationException e) {
            return null;
        }
    }

    int count(Object stack) {
        return Ref.intValue(game.optCall(stack, "getCount"), 0);
    }

    /**
     * Key 1.20.5+ DataComponents on a stack (swing_animation, custom_model_data, item_model, blocks_attacks,
     * custom_data and patched component keys). Returns null on empty stacks or pre-1.20.5 versions.
     */
    Map<String, Object> components(Object stack) {
        if (stack == null || Boolean.TRUE.equals(game.optCall(stack, "isEmpty"))) {
            return null;
        }
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        Object swingAnim = game.optCall(stack, "getSwingAnimation");
        if (swingAnim == null) {
            swingAnim = component(stack, "SWING_ANIMATION");
        }
        if (swingAnim != null) {
            Map<String, Object> sa = new LinkedHashMap<String, Object>();
            Object type = game.optCall(swingAnim, "type");
            if (type != null) {
                Object name = game.optCall(type, "getSerializedName");
                sa.put("type", name != null ? name.toString() : ref.enumName(type).toLowerCase(Locale.ROOT));
            }
            Object dur = game.optCall(swingAnim, "duration");
            if (dur instanceof Number) {
                sa.put("duration", ((Number) dur).intValue());
            }
            if (!sa.isEmpty()) {
                out.put("swingAnimation", sa);
            }
        }
        Object cmd = component(stack, "CUSTOM_MODEL_DATA");
        if (cmd != null) {
            Map<String, Object> cmdMap = describeCustomModelData(cmd);
            if (!cmdMap.isEmpty()) {
                out.put("customModelData", cmdMap);
            }
        }
        Object itemModel = component(stack, "ITEM_MODEL");
        if (itemModel != null) {
            out.put("itemModel", itemModel.toString());
        }
        if (component(stack, "BLOCKS_ATTACKS") != null) {
            out.put("blocksAttacks", true);
        }
        Object customData = component(stack, "CUSTOM_DATA");
        if (customData != null && !Boolean.TRUE.equals(game.optCall(customData, "isEmpty"))) {
            Object tag = game.optCall(customData, "copyTag");
            String text = tag != null ? tag.toString() : customData.toString();
            if (text != null && !text.isEmpty()) {
                out.put("customData", text.length() > 512 ? text.substring(0, 512) + "..." : text);
            }
        }
        List<String> patchKeys = patchKeys(stack);
        if (!patchKeys.isEmpty()) {
            out.put("patchKeys", patchKeys);
        }
        return out.isEmpty() ? null : out;
    }

    private Object component(Object stack, String dataComponentField) {
        Class<?> holder = ref.cls("net.minecraft.core.component.DataComponents");
        if (holder == null) {
            return null;
        }
        try {
            Object type = ref.getStatic(holder, dataComponentField);
            if (type == null) {
                return null;
            }
            Method get = ref.method(stack.getClass(), "get", 1, "net.minecraft.core.component.DataComponentType");
            if (get == null) {
                get = ref.method(stack.getClass(), "get", 1);
            }
            return get == null ? null : get.invoke(stack, type);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private Map<String, Object> describeCustomModelData(Object cmd) {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        Object floats = game.optCall(cmd, "floats");
        if (floats instanceof List && !((List<?>) floats).isEmpty()) {
            m.put("floats", floats);
        }
        Object flags = game.optCall(cmd, "flags");
        if (flags instanceof List && !((List<?>) flags).isEmpty()) {
            m.put("flags", flags);
        }
        Object strings = game.optCall(cmd, "strings");
        if (strings instanceof List && !((List<?>) strings).isEmpty()) {
            m.put("strings", strings);
        }
        Object colors = game.optCall(cmd, "colors");
        if (colors instanceof List && !((List<?>) colors).isEmpty()) {
            List<?> raw = (List<?>) colors;
            List<Integer> ints = new ArrayList<Integer>(raw.size());
            List<String> hex = new ArrayList<String>(raw.size());
            for (Object c : raw) {
                if (c instanceof Number) {
                    int rgb = ((Number) c).intValue();
                    ints.add(rgb);
                    hex.add(String.format(Locale.ROOT, "#%06x", rgb & 0xFFFFFF));
                }
            }
            if (!ints.isEmpty()) {
                m.put("colors", ints);
                m.put("colorsHex", hex);
            }
        }
        if (m.isEmpty()) {
            // 1.20.5–1.21.3 single integer CustomModelData(int value)
            Object val = game.optCall(cmd, "value");
            if (val instanceof Number) {
                m.put("value", ((Number) val).intValue());
            }
        }
        return m;
    }

    private List<String> patchKeys(Object stack) {
        List<String> keys = new ArrayList<String>();
        Object patch = game.optCall(stack, "getComponentsPatch");
        if (patch == null) {
            return keys;
        }
        Object entries = game.optCall(patch, "entrySet");
        if (!(entries instanceof Set)) {
            return keys;
        }
        for (Object raw : (Set<?>) entries) {
            if (!(raw instanceof Map.Entry)) {
                continue;
            }
            Map.Entry<?, ?> entry = (Map.Entry<?, ?>) raw;
            String id = world.registryKey("DATA_COMPONENT_TYPE", entry.getKey());
            if (id == null) {
                continue;
            }
            boolean removed = entry.getValue() instanceof Optional && !((Optional<?>) entry.getValue()).isPresent();
            keys.add(removed ? "!" + id : id);
        }
        Collections.sort(keys);
        return keys;
    }

    // ---------------------------------------------------------------- player inventory

    Object playerInventory(Object player) {
        Object inv = game.optCall(player, "getInventory");
        if (inv == null) {
            inv = game.optGet(player, "inventory");
        }
        if (inv == null) {
            throw new ProbeException("unsupported", "Player inventory not found");
        }
        return inv;
    }

    int size(Object inv) {
        return Ref.intValue(game.optCall(inv, "getContainerSize"), 41);
    }

    Object stackAt(Object inv, int slot) throws Exception {
        Method getItem = ref.method(inv.getClass(), "getItem", 1, "int");
        return getItem.invoke(inv, slot);
    }

    int selectedSlot(Object inv) {
        Object v = game.optCall(inv, "getSelectedSlot");
        if (v == null) {
            v = game.optGet(inv, "selected");
        }
        return Ref.intValue(v, 0);
    }

    /** How many items with this id the player carries. */
    int countInInventory(Object player, String id) throws Exception {
        Object inv = playerInventory(player);
        int total = 0;
        for (int i = 0, n = size(inv); i < n; i++) {
            Object stack = stackAt(inv, i);
            if (id.equals(itemId(stack))) {
                total += count(stack);
            }
        }
        return total;
    }

    // ---------------------------------------------------------------- menus

    /** The open menu: a container, or the player's inventory menu when none is open. */
    Object menu(Object player) {
        return game.optGet(player, "containerMenu");
    }

    boolean containerOpen(Object player) {
        Object menu = menu(player);
        return menu != null && menu != game.optGet(player, "inventoryMenu");
    }

    /** The stack on the mouse cursor: held by the menu since 1.17, by the player's inventory before. */
    Object carried(Object player) {
        Object stack = game.optCall(menu(player), "getCarried");
        return stack != null ? stack : game.optCall(playerInventory(player), "getCarried");
    }

    String menuType(Object menu) {
        Object type = game.optCall(menu, "getType");
        return type == null ? null : world.registryKey("MENU", type);
    }

    List<?> slots(Object menu) {
        return (List<?>) game.optGet(menu, "slots");
    }

    Object slotStack(Object slot) {
        return game.optCall(slot, "getItem");
    }

    boolean isPlayerSlot(Object slot) {
        Class<?> inventoryClass = ref.cls("net.minecraft.world.entity.player.Inventory");
        return inventoryClass != null && inventoryClass.isInstance(game.optGet(slot, "container"));
    }

    /** Index of the menu slot showing slot {@code inventorySlot} of the player's inventory, or -1. */
    int menuSlotOf(Object menu, Object inv, int inventorySlot) {
        List<?> slots = slots(menu);
        for (int i = 0; i < slots.size(); i++) {
            Object s = slots.get(i);
            if (game.optGet(s, "container") == inv && Ref.intValue(game.optGet(s, "slot"), -1) == inventorySlot) {
                return i;
            }
        }
        return -1;
    }

    /**
     * Clicks a slot of the open menu like the player would. {@code mode}: pickup, quick_move, swap, clone, throw,
     * quick_craft or pickup_all; slot -999 is outside the window.
     */
    void click(Object mc, Object player, int slot, int button, String mode) throws Exception {
        Class<?> typeClass = ref.cls("net.minecraft.world.inventory.ContainerInput", "net.minecraft.world.inventory.ClickType");
        Object type;
        try {
            type = ref.getStatic(typeClass, mode.toUpperCase(Locale.ROOT));
        } catch (NoSuchFieldException e) {
            throw new ProbeException("bad_request", "Unknown click mode " + mode);
        }
        Object gameMode = game.optGet(mc, "gameMode");
        Method m = ref.method(gameMode.getClass(), "handleContainerInput", 5);
        if (m == null) {
            m = ref.method(gameMode.getClass(), "handleInventoryMouseClick", 5);
        }
        if (m == null) {
            throw new ProbeException("unsupported", "No container click API in this version");
        }
        m.invoke(gameMode, game.containerId(menu(player)), slot, button, type, player);
    }
}
