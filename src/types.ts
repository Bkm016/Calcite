import type { CalcitePaths } from './paths.js';

export type RenderMode = 'off' | 'on-demand' | 'always';

/**
 * Linux GPU acceleration setting:
 * - "auto" (default): probe for a hardware GPU and VirtualGL EGL backend, falling back to Mesa software GL with a warning.
 * - "off": force Mesa llvmpipe software rendering on Linux.
 * - Explicit device: "/dev/dri/renderD128", "egl", "egl0", GPU index ("0", "1"), vendor ("nvidia", "amd", "intel"),
 *   or headless Xorg fallback ("xorg", "xorg:<device>", "xorg::<display>"). Fails fast when unavailable.
 */
export type GpuMode = string;

export type GpuBackend = 'virtualgl' | 'xorg' | 'native' | 'software';

/** OpenGL / graphics device information reported live from the running game via the probe. */
export interface GraphicsInfo {
  /** GL_RENDERER (or Blaze3D device name), e.g. "NVIDIA GeForce RTX 5090 D/PCIe/SSE2". */
  renderer?: string;
  /** GL_VENDOR, e.g. "NVIDIA Corporation", "AMD", "Intel", "Mesa". */
  vendor?: string;
  /** GL_VERSION or driver version string. */
  version?: string;
  /** Graphics API backend when reported by the game (e.g. "OpenGL", "Vulkan"). */
  backend?: string;
}

/** GPU acceleration status of a client. */
export interface GpuStatus {
  /** Requested GPU mode ("auto", "off", or an explicit device spec). */
  requested: GpuMode;
  /** Active rendering backend selected for this client. */
  backend: GpuBackend;
  /** Target DRI render node, VirtualGL EGL device, or Xorg display (e.g. "/dev/dri/renderD128", "egl0", ":100"). */
  device?: string;
  /** Why "auto" fell back to software rendering, when applicable. */
  fallbackReason?: string;
  /** Live GL_RENDERER reported by the running game once connected. */
  renderer?: string;
  /** Live GL_VENDOR reported by the running game once connected. */
  vendor?: string;
  /** Live GL_VERSION reported by the running game once connected. */
  version?: string;
  /** Graphics API backend reported by the game (e.g. "OpenGL", "Vulkan"). */
  api?: string;
}

export type Account = { type: 'offline'; username: string } | { type: 'microsoft'; name?: string };

export type Phase =
  | 'idle'
  | 'preparing'
  | 'waiting_for_server'
  | 'starting'
  | 'connecting'
  | 'in_game'
  | 'disconnected'
  | 'reconnecting'
  | 'stopping'
  | 'stopped'
  | 'crashed';

export interface ServerAddress {
  host: string;
  port: number;
}

export interface ClientOptions {
  /** Instance name; also the game directory name. Letters, digits, '-', '_' and '.' only. */
  name: string;
  /** Minecraft version id, "latest" or "snapshot". */
  version: string;
  /**
   * Mod loader: "fabric", "forge" or "neoforge", optionally with a loader version ("fabric@0.19.5"). Installed on
   * first use; without a version the newest installed one (or the loader's current release) is used.
   */
  loader?: string;
  /**
   * Mods to put in the game's mods folder (needs a loader): local jars or folders of jars, http(s) URLs, or
   * "modrinth:<project>[@<version>]" (resolved for this Minecraft version and loader, with required dependencies).
   * Mods Calcite placed earlier and no longer listed are removed; other files in the folder are kept.
   */
  mods?: string[];
  /**
   * Probe extensions: jars implementing {@code calcite.probe.api.CalciteExtension} (local files or http(s) URLs).
   * They add commands ({@link ExtensionCommand}) and events to the bot; see the README.
   */
  extensions?: string[];
  /** Server to join ("host[:port]"). Without a server or a world the client stays on the title screen. */
  server?: string | ServerAddress;
  /** Singleplayer world to play in instead of a server: a save name, created when missing. */
  world?: string | WorldOptions;
  /** Account: offline (any username, for online-mode=false servers) or a stored Microsoft account. */
  account?: Account;
  /**
   * World rendering: 'off' (no renderer, cheapest, no screenshots), 'on-demand' (renders only for screenshots/recording),
   * 'always' (continuous rendering). Defaults to 'always' on macOS interactive mode (when {@link background} is false),
   * and 'on-demand' elsewhere. Rendering needs a display (Linux: DISPLAY or Xvfb) and, with an offline account, Linux.
   */
  render?: RenderMode;
  /** With render 'off', skip idle world drawing. Crosshair updates then follow game ticks instead of frames. */
  headlessIdle?: boolean;
  /**
   * Unattended background mode (default false). On macOS, default mode shows a normal visible window that never steals
   * focus or keyboard/mouse from the user; setting {@code background: true} hides the GLFW window ({@code GLFW_VISIBLE=false}),
   * defaults {@code render} to {@code 'on-demand'} and keeps {@code maxFps} low. On Linux, prefers virtual Xvfb display.
   */
  background?: boolean;
  /**
   * Linux GPU rendering mode: 'auto' (default, uses hardware GPU via Xvfb + VirtualGL EGL when available and falls
   * back to software rendering), 'off' (force Mesa llvmpipe), or an explicit device ('/dev/dri/renderD128', 'egl0',
   * '0', 'nvidia', 'amd', 'intel', 'xorg', 'xorg::1'). Ignored on Windows/macOS.
   */
  gpu?: GpuMode;
  /** Explicit java executable for the game. */
  javaPath?: string;
  /** Download a Temurin runtime when the required Java is missing (default true). */
  allowJavaDownload?: boolean;
  /** Max heap, e.g. "2G" (default "2G"). */
  memory?: string;
  /** Extra JVM / game arguments (must not contain spaces). */
  jvmArgs?: string[];
  gameArgs?: string[];
  renderDistance?: number;
  maxFps?: number;
  /** Game language, e.g. "zh_cn" or "en_us" (default: the game's, en_us). Decides the language of tips, item names and chat text. */
  language?: string;
  /** Reconnect (relaunch) after a disconnect or crash. Default: enabled, 10 attempts. */
  reconnect?: boolean | { maxAttempts?: number };
  /** How long to wait for the server port before launching (default 120 s). */
  waitForServerMs?: number;
  /** Overall start timeout including downloads (default 15 min). */
  startTimeoutMs?: number;
  paths?: CalcitePaths;
}

export interface LogLine {
  seq: number;
  time: number;
  source: 'game' | 'calcite';
  line: string;
}

/** A command added by a probe extension or a mod (through the mod bridge). */
export interface ExtensionCommand {
  /** Full name, e.g. "hud.bossbars". */
  name: string;
  description?: string;
  /** JSON schema of the arguments, when the extension declares one. */
  schema?: Record<string, unknown>;
  /** Extension id, or "mod" for commands registered by a mod through the bridge. */
  source: string;
}

export interface ExtensionInfo {
  jar: string;
  ids: string[];
  /** Why the jar could not be loaded. */
  error?: string;
}

/**
 * An event from the game: built-in ones ("world.join", "player.hurt", "inventory.change", ... — see the README)
 * and those sent by extensions and mods.
 */
export interface GameEvent {
  seq: number;
  time: number;
  name: string;
  data: unknown;
}

/** @deprecated Renamed to {@link GameEvent}. */
export type ExtensionEvent = GameEvent;

export interface ChatLine {
  seq: number;
  time: number;
  message: string;
}

export interface PlayerSwingState {
  swinging?: boolean;
  swingTime?: number;
  duration?: number;
  attackAnim?: number;
  /** SwingAnimationType of the held main-hand item (e.g. "whack", "none", "stab"). */
  animationType?: string;
}

export interface PlayerState {
  id?: number;
  uuid?: string;
  name?: string;
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  pitch?: number;
  /** Movement in blocks per game tick. */
  vx?: number;
  vy?: number;
  vz?: number;
  onGround?: boolean;
  inWater?: boolean;
  health?: number;
  food?: number;
  /** survival, creative, adventure or spectator. */
  gameMode?: string;
  dimension?: string;
  /** Live hand-swing animation state (client-side LivingEntity fields + held SwingAnimationType). */
  swing?: PlayerSwingState;
}

export interface MoveControls {
  forward?: boolean;
  back?: boolean;
  left?: boolean;
  right?: boolean;
  jump?: boolean;
  sneak?: boolean;
  sprint?: boolean;
}

export interface BlockPosition {
  x: number;
  y: number;
  z: number;
}

export type BlockFace = 'down' | 'up' | 'north' | 'south' | 'west' | 'east';

export type ClickMode = 'pickup' | 'quick_move' | 'swap' | 'clone' | 'throw' | 'quick_craft' | 'pickup_all';

export interface WalkOptions {
  /** Target height; without it any height at x/z counts. */
  y?: number;
  /** Stop within this many blocks (default 0.5). */
  range?: number;
  sprint?: boolean;
  /** Walk in a straight line instead of planning a path. */
  direct?: boolean;
  /** Stop with reason "damaged" when the player is hurt. */
  stopOnDamage?: boolean;
  timeoutMs?: number;
}

export interface WalkResult {
  arrived: boolean;
  /**
   * Why it stopped early: "no_path" (unreachable through the loaded terrain; the player still gets as close as
   * it can), "stuck", "off_path" (pushed away and re-planning failed), "timeout" or "damaged".
   */
  reason?: string;
  /** Remaining distance. */
  distance: number;
  x: number;
  y: number;
  z: number;
  /** How often the path was planned again after the player was pushed off it. */
  replans?: number;
}

export interface DigResult {
  broken: boolean;
  reason?: string;
  block?: string;
  ticks?: number;
}

export interface BlockMatch extends BlockPosition {
  id: string;
  /** Distance from the player's feet. */
  distance: number;
}

export interface BlockSearch {
  /** Block ids or patterns: "oak_log", "minecraft:*_ore", "*planks" ("minecraft:" is implied). */
  blocks: string | string[];
  /** Search radius around the player in blocks (default 32, at most 128). */
  radius?: number;
  /** Most matches to return, nearest first (default 16). */
  limit?: number;
}

export interface BlockSearchResult {
  count: number;
  /** The search ran out of time before covering the whole radius. */
  truncated?: boolean;
  blocks: BlockMatch[];
}

export interface NearbyEntity {
  id: number;
  type: string;
  name?: string;
  /** Position relative to the player: [dx, dy, dz]. */
  offset: [number, number, number];
  distance: number;
  health?: number;
}

/** A compact description of the player's surroundings, sized for a language model. */
export interface Surroundings {
  x: number;
  y: number;
  z: number;
  facing: string;
  dimension?: string;
  biome?: string;
  /** 0-23999; 0 is sunrise, 6000 noon, 13000 night. */
  timeOfDay?: number;
  raining?: boolean;
  thundering?: boolean;
  /** The block under the player's feet. */
  standingOn?: string;
  /** The block the player stands in, when not air (water, tall grass, ...). */
  in?: string;
  /** Top-down map rows from north to south, west to east; the player is '@'. See {@link legend}. */
  map: string[];
  /** World [x, z] of the map's first character. */
  mapOrigin: [number, number];
  /** What the map characters mean. */
  legend: string;
  /** Most common blocks around the player with the nearest position of each. */
  blocks: { id: string; count: number; nearest: [number, number, number] }[];
  entities: NearbyEntity[];
}

export interface CraftResult {
  item: string;
  /** Items made. */
  crafted: number;
  /** Items asked for. */
  count: number;
  /** Set when fewer than {@code count} were crafted: "missing_ingredients", "inventory_full", "timeout", ... */
  reason?: string;
}

export interface TransferResult {
  item: string;
  moved: number;
  container: ContainerInfo;
}

/** The action that is running (walk_to, dig, craft, continuous attack) and its progress. */
export interface TaskStatus {
  running: boolean;
  /** "walk_to", "dig", "craft" or "attack". */
  name?: string;
  ticks?: number;
  [progress: string]: unknown;
}

export interface HitTarget {
  type: 'block' | 'entity' | 'miss';
  x?: number;
  y?: number;
  z?: number;
  face?: BlockFace;
  block?: string;
  entity?: EntityInfo;
  holdTicks?: number;
  /** attack: the attack cooldown when the hit landed, 0 to 1 (damage scales with it). */
  strength?: number;
}

/** The outcome of attack(); continuous attacks add the hit count and how they ended. */
export interface AttackResult extends HitTarget {
  /** Hits landed while attacking continuously. */
  attacks?: number;
  /** The target died during a continuous attack. */
  killed?: boolean;
  /** Why a continuous attack ended before the target died: "timeout", "damaged" or "out_of_reach". */
  reason?: string;
}

export interface BlockInfo extends BlockPosition {
  /** false when the chunk is not loaded on the client. */
  loaded?: boolean;
  id?: string;
  air?: boolean;
  /** Block state properties, e.g. "facing=north,type=single,waterlogged=false". */
  properties?: string;
}

export interface ItemInfo {
  id: string;
  count: number;
  name: string;
  damage?: number;
  maxDamage?: number;
}

export interface ItemComponents {
  swingAnimation?: { type: string; duration?: number };
  customModelData?: {
    value?: number;
    floats?: number[];
    flags?: boolean[];
    strings?: string[];
    colors?: number[];
    colorsHex?: string[];
  };
  itemModel?: string;
  blocksAttacks?: boolean;
  customData?: string;
  /** Patched component registry ids on this stack ("!" prefix denotes a removed default component). */
  patchKeys?: string[];
}

/** One stack with the tooltip lines the client renders on hover. */
export interface ItemDetails extends Partial<ItemInfo> {
  /** The requested slot: an inventory slot, or a window slot when read from an open container. */
  slot: number;
  /** Inventory reads: the same slot in the open window, or null when the window does not show it. */
  menuSlot?: number | null;
  /** The slot is empty; the item fields and tooltip are then absent. */
  empty?: boolean;
  /** Hover lines: name, enchantments, lore, attributes, potion effects, ... */
  tooltip?: string[];
  /** Key 1.20.5+ DataComponents on this stack (swing_animation, custom_model_data, item_model, ...). */
  components?: ItemComponents;
}

export interface InventoryInfo {
  /** Selected hotbar slot (0-8). */
  selected: number;
  /**
   * Non-empty slots: 0-8 hotbar, 9-35 main, 36-39 armor, 40 offhand. {@code menuSlot} is the same slot as the open
   * window numbers it (what {@link Client.click} takes; the offhand is 45 in the inventory window); null when the
   * open window does not show it.
   */
  items: (ItemInfo & { slot: number; menuSlot: number | null })[];
}

export interface ContainerInfo {
  /** A container other than the player's own inventory is open. */
  open: boolean;
  containerId?: number;
  /** Menu type, e.g. "minecraft:generic_9x3" for a chest. */
  type?: string | null;
  title?: string;
  /** Total slots; slots 0..containerSlots-1 belong to the container, the rest to the player. */
  size?: number;
  containerSlots?: number;
  /** Non-empty slots (menu slot index; inventorySlot for the player's own slots). */
  items?: (ItemInfo & { slot: number; inventorySlot?: number })[];
  /** Stack held by the cursor. */
  carried?: ItemInfo;
  /** Smelting state of a furnace, smoker or blast furnace; progress and fuel are 0-1. */
  furnace?: { lit: boolean; progress?: number; fuel?: number };
}

export interface GameState {
  ready: boolean;
  headless: boolean;
  inGame: boolean;
  screen?: string | null;
  /** A resource (re)load overlay is showing. */
  loading?: boolean;
  disconnectReason?: string | null;
  fps?: number;
  noRender?: boolean;
  /** Live OpenGL / GPU renderer info reported from the game's render thread. */
  graphics?: GraphicsInfo;
  player?: PlayerState;
}

export interface EntityInfo {
  id: number;
  uuid: string;
  type: string;
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  pitch?: number;
  name?: string;
  customName?: string;
  vehicleId?: number | null;
  invisible?: boolean;
  removed?: boolean;
}

export interface EntityQuery {
  /** Only entities within this distance of the player (blocks). */
  radius?: number;
  /** Entity type id, e.g. "minecraft:villager" (the "minecraft:" prefix is optional). */
  type?: string;
  uuid?: string;
  /** Substring match on name or custom name (case-insensitive). */
  name?: string;
  limit?: number;
  includeSelf?: boolean;
}

export interface RecordingRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  fullScreen?: boolean;
  /** X11 window id when matched to a specific client window (e.g. "0x400005"). */
  windowId?: string;
}

export type MouseSpace = 'window' | 'norm' | 'root';

export interface MouseMoveOptions {
  /** Smooth move duration in milliseconds (default 0 = instant). */
  durationMs?: number;
  /** Explicit interpolation step count when durationMs > 0. */
  steps?: number;
  /** Coordinate space: "window" (client pixels, default), "norm" (0..1), or "root" (X11 screen). */
  space?: MouseSpace;
}

export interface MouseClickOptions extends MouseMoveOptions {
  /** Optional target X coordinate; omits move when absent. */
  x?: number;
  /** Optional target Y coordinate; omits move when absent. */
  y?: number;
  /** X11 mouse button: 1 = left (default), 2 = middle, 3 = right. */
  button?: number;
  /** Hold duration in milliseconds between mousedown and mouseup (default 40). */
  holdMs?: number;
}

export interface KeyPressOptions {
  /** Repeat count (default 1). */
  repeat?: number;
  /** Delay between repeats in milliseconds (default 100). */
  delayMs?: number;
}

export interface PanLookOptions {
  /** Target absolute yaw (degrees); interpolated along the shortest arc. */
  yaw?: number;
  /** Target absolute pitch (degrees, clamped to [-90, 90]). */
  pitch?: number;
  /** Relative yaw delta (degrees); overrides {@link yaw} when provided. */
  dyaw?: number;
  /** Relative pitch delta (degrees); overrides {@link pitch} when provided. */
  dpitch?: number;
  /** Smooth pan duration in milliseconds (default 1000). */
  durationMs?: number;
  /** Explicit step count; defaults to ~30-60 Hz over durationMs. */
  steps?: number;
}

export interface StoryboardStep {
  note?: string;
  /** Seconds to wait. */
  wait?: number;
  /** One or more REPL / command / chat lines (e.g. "/tp ...", ":look 0 -90", ":close"). */
  exec?: string | string[];
  /** Focus the Minecraft window before interacting. */
  focus?: boolean;
  move?: { x: number; y: number; duration?: number; steps?: number; space?: MouseSpace };
  click?:
    | boolean
    | {
        x?: number;
        y?: number;
        button?: number;
        duration?: number;
        steps?: number;
        hold?: number;
        space?: MouseSpace;
      };
  key?: string | { key: string; repeat?: number; delay?: number };
  pan?: { yaw?: number; pitch?: number; dyaw?: number; dpitch?: number; duration?: number; steps?: number };
  /** Take a screenshot and write the PNG to this path. */
  shot?: string;
}

/** Video capture backend: OpenGL PBO readback ("framebuffer"), Linux X11 grab ("x11grab"), or platform default ("auto"). */
export type RecordingBackend = 'auto' | 'framebuffer' | 'x11grab';

/** Concrete resolved recording backend. */
export type ResolvedRecordingBackend = 'framebuffer' | 'x11grab';

/** Video recording clock: real-time wall-clock sampling ("realtime") or deterministic 1/fps step ("fixed"). */
export type RecordingClock = 'realtime' | 'fixed';

/** Video encoder preference for the framebuffer backend ("auto" prefers VideoToolbox on macOS, libx264 elsewhere). */
export type RecordingCodec = 'auto' | 'h264' | 'hevc' | 'h264_videotoolbox' | 'hevc_videotoolbox' | 'libx264' | 'libx265';

/** Output resolution scale for the framebuffer backend: full Retina pixels ("native"), 1x logical window ("logical"), or multiplier. */
export type RecordingScale = 'native' | 'logical' | number;

export interface Storyboard {
  name?: string;
  description?: string;
  output?: string;
  fps?: number;
  crf?: number;
  cursor?: boolean;
  fullScreen?: boolean;
  backend?: RecordingBackend;
  clock?: RecordingClock;
  pace?: boolean;
  threads?: number;
  codec?: RecordingCodec;
  width?: number;
  height?: number;
  scale?: RecordingScale;
  /** Seconds to record before running {@link steps} (default 0.3). */
  preroll?: number;
  /** Seconds to record after {@link steps} finish (default 0.5). */
  postroll?: number;
  /** Steps run before recording starts. */
  setup?: StoryboardStep[];
  /** Steps run while recording. */
  steps: StoryboardStep[];
  /** Best-effort cleanup steps run after recording stops. */
  teardown?: StoryboardStep[];
}

export interface StoryboardRunOptions {
  output?: string;
  fps?: number;
  crf?: number;
  cursor?: boolean;
  fullScreen?: boolean;
  backend?: RecordingBackend;
  clock?: RecordingClock;
  pace?: boolean;
  threads?: number;
  codec?: RecordingCodec;
  width?: number;
  height?: number;
  scale?: RecordingScale;
  /** Validate and log steps without recording or interacting with the client. */
  dryRun?: boolean;
  onLog?: (line: string) => void;
}

export interface StoryboardResult {
  recording?: RecordingResult;
  shots: string[];
  stepsExecuted: number;
  dryRun: boolean;
}

export interface RecordOptions {
  /** Output video path (default: <gameDir>/recordings/calcite-<timestamp>.mp4). */
  output?: string;
  /** Target frames per second, 1-120 (default 30). */
  fps?: number;
  /** Quality 0-51 (H.264/H.265 CRF; mapped to VideoToolbox -q:v on macOS); lower is sharper (default 20). */
  crf?: number;
  /** Draw the X11 mouse cursor in the video (x11grab only, default true). */
  cursor?: boolean;
  /** Capture the full X11 display instead of cropping to the Minecraft window (x11grab only, default false). */
  fullScreen?: boolean;
  /** Optional libx264/libx265 preset override (default: "ultrafast" for >= 45fps, else "veryfast"). */
  preset?: string;
  /** Software encoder thread budget (default 4). */
  threads?: number;
  /** Milliseconds to wait after enabling on-demand rendering before capturing (default 250). */
  warmupMs?: number;
  /** Capture backend: "auto" (Linux realtime -> x11grab; macOS/Windows/fixed -> framebuffer), "framebuffer", or "x11grab". */
  backend?: RecordingBackend;
  /** Recording clock: "realtime" (wall-clock sampling, default) or "fixed" (deterministic 1/fps client timestep). */
  clock?: RecordingClock;
  /** Video encoder preference for the framebuffer backend (default "auto": VideoToolbox on macOS, libx264 elsewhere). */
  codec?: RecordingCodec;
  /** Explicit output video width in pixels (framebuffer backend; rounded down to even; preserves aspect if height omitted). */
  width?: number;
  /** Explicit output video height in pixels (framebuffer backend; rounded down to even; preserves aspect if width omitted). */
  height?: number;
  /** Retina / framebuffer scaling (framebuffer backend): "native" (default), "logical" (1x window size), or numeric multiplier. */
  scale?: RecordingScale;
  /** Fixed-timestep only: pace wall-clock speed to at most 1x real time so servers stay in sync while never dropping frames when slow (default true). */
  pace?: boolean;
}

export interface RecordingStatus {
  output: string;
  pid: number;
  fps: number;
  crf: number;
  cursor: boolean;
  backend: ResolvedRecordingBackend;
  clock: RecordingClock;
  encoder?: string;
  display?: string;
  region: RecordingRegion;
  framebufferWidth?: number;
  framebufferHeight?: number;
  windowWidth?: number;
  windowHeight?: number;
  scaleFactor?: number;
  startedAt: number;
  elapsedMs: number;
}

export interface RecordingResult {
  path: string;
  durationMs: number;
  fps?: number;
  frames?: number;
  width?: number;
  height?: number;
  bytes?: number;
  backend?: ResolvedRecordingBackend;
  clock?: RecordingClock;
  encoder?: string;
  droppedFrames?: number;
  firstVirtualTimeNanos?: string;
  lastVirtualTimeNanos?: string;
  frameStartLead?: number;
  limiterChanged?: boolean;
}

export interface ClientStatus {
  name: string;
  version: string;
  /** Mod loader and its version, e.g. "fabric@0.19.5". */
  loader?: string;
  /** File names of the mods Calcite placed in the mods folder. */
  mods?: string[];
  /** Extension jars passed to the probe. */
  extensions?: string[];
  phase: Phase;
  render: RenderMode;
  headless: boolean;
  /** True when launched in unattended background mode. */
  background?: boolean;
  /** GPU acceleration backend, target device and live GL_RENDERER / GL_VENDOR once reported. */
  gpu?: GpuStatus;
  /** X11 display attached to this client when rendering on Linux. */
  display?: string;
  /** Active video recording, if one is in progress. */
  recording?: RecordingStatus;
  account: Account;
  server?: ServerAddress;
  world?: WorldOptions;
  gameDir: string;
  pid?: number;
  java?: string;
  startedAt?: number;
  reconnects: number;
  lastError?: string;
  probeConnected: boolean;
  game?: GameState;
}

/** Events emitted by a client, with their listener arguments. */
export interface ClientEvents {
  phase: [phase: Phase];
  log: [line: LogLine];
  chat: [line: ChatLine];
  state: [state: GameState];
  /** A built-in game event or one sent by an extension. */
  event: [event: GameEvent];
  /** The game process exited (also before a reconnect). */
  exit: [code: number | null];
  error: [error: Error];
}

export class CalciteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CalciteError';
  }
}

export interface WorldOptions {
  /** Save folder name (letters, digits, - _ and spaces). */
  name: string;
  /** Create the world when it does not exist (default true). */
  create?: boolean;
  /** Game mode of a new world (default survival); new worlds always allow commands. */
  gameMode?: 'survival' | 'creative' | 'hardcore';
  /** Seed of a new world. */
  seed?: string;
}

const WORLD_NAME_RE = /^[\p{L}\p{N}_-](?:[\p{L}\p{N} _-]{0,62}[\p{L}\p{N}_-])?$/u;

export function parseWorld(world: string | WorldOptions): WorldOptions {
  const w = typeof world === 'string' ? { name: world } : world;
  if (!WORLD_NAME_RE.test(w.name)) {
    throw new CalciteError('bad_world', `Invalid world name "${w.name}" (allowed: letters, digits, - _ and inner spaces, up to 64)`);
  }
  return { create: true, gameMode: 'survival', ...w };
}

export function parseServer(server: string | ServerAddress): ServerAddress {
  if (typeof server !== 'string') return { host: server.host, port: server.port || 25565 };
  const s = server.trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (v6) return { host: v6[1], port: v6[2] ? Number(v6[2]) : 25565 };
  const idx = s.lastIndexOf(':');
  if (idx > 0 && s.indexOf(':') === idx) return { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
  return { host: s, port: 25565 };
}

/** Offline username derived from a client name (3-16 chars of [A-Za-z0-9_]). */
export function defaultUsername(name: string): string {
  return name
    .replace(/[^A-Za-z0-9_]/g, '_')
    .slice(0, 16)
    .padEnd(3, '_');
}
