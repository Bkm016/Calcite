import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { which } from './display.js';
import { logger } from './log.js';
import {
  CalciteError,
  type RecordOptions,
  type RecordingBackend,
  type RecordingClock,
  type RecordingCodec,
  type RecordingRegion,
  type RecordingResult,
  type RecordingScale,
  type RecordingStatus,
  type ResolvedRecordingBackend,
} from './types.js';

const execFileAsync = promisify(execFile);
const log = logger('recorder');

const DEFAULT_FPS = 30;
const DEFAULT_CRF = 20;
const DEFAULT_WARMUP_MS = 250;
const STARTUP_CHECK_MS = 200;
const STOP_GRACE_MS = 5_000;
const FB_EOF_GRACE_MS = 15_000;
const STOP_TERM_MS = 3_000;
const MAX_STDERR = 4096;

const MC_TITLE_RE = /Minecraft|GLFW|LWJGL|SDL/i;
const ROOT_GEOM_RE = /-geometry\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/;
const TREE_LINE_RE =
  /^\s*(0x[0-9a-fA-F]+)\s+(?:"([^"]*)"|\(has no name\)):\s*\([^)]*\)\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)\s+\+(-?\d+)\+(-?\d+)/;

const VALID_BACKENDS = new Set<string>(['auto', 'framebuffer', 'x11grab']);
const VALID_CLOCKS = new Set<string>(['realtime', 'fixed']);
const VALID_CODECS = new Set<string>(['auto', 'h264', 'hevc', 'h264_videotoolbox', 'hevc_videotoolbox', 'libx264', 'libx265']);

const encoderCache = new Map<string, Set<string>>();

/** Rounds {@code n} down to an even positive integer (at least 2), as required by yuv420p encoders. */
export function evenDimension(n: number): number {
  const floored = Math.floor(n);
  if (floored < 2) return 2;
  return floored % 2 === 0 ? floored : floored - 1;
}

/** Clamps a capture region inside the root display bounds and ensures even width/height. */
export function clampRegion(
  region: { x: number; y: number; width: number; height: number; windowId?: string },
  root: { width: number; height: number },
  fullScreen = false,
): RecordingRegion {
  const x = Math.max(0, Math.min(Math.floor(region.x), Math.max(0, root.width - 2)));
  const y = Math.max(0, Math.min(Math.floor(region.y), Math.max(0, root.height - 2)));
  const width = evenDimension(Math.min(region.width, root.width - x));
  const height = evenDimension(Math.min(region.height, root.height - y));
  return { x, y, width, height, fullScreen, ...(region.windowId ? { windowId: region.windowId } : {}) };
}

/** Parses root screen dimensions from {@code xwininfo -root} output. */
export function parseRootGeometry(output: string): { width: number; height: number } | null {
  const m = ROOT_GEOM_RE.exec(output);
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) return null;
  return { width, height };
}

/**
 * Picks the Minecraft client window geometry from {@code xwininfo -root -tree} output.
 * Prefers windows whose title matches Minecraft/GLFW/LWJGL/SDL, falling back to the largest non-root window.
 */
export function parseWindowGeometry(treeOutput: string, root: { width: number; height: number }): RecordingRegion | null {
  interface Candidate {
    windowId: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    area: number;
    titledMatch: boolean;
  }
  const candidates: Candidate[] = [];
  for (const line of treeOutput.split(/\r?\n/)) {
    const m = TREE_LINE_RE.exec(line);
    if (!m) continue;
    const windowId = m[1];
    const title = m[2] || '';
    const width = Number(m[3]);
    const height = Number(m[4]);
    const absX = Number(m[7]);
    const absY = Number(m[8]);
    if (width < 100 || height < 100) continue;
    // Skip windows identical to the full root canvas unless they explicitly match Minecraft
    const titledMatch = MC_TITLE_RE.test(title);
    if (!titledMatch && width === root.width && height === root.height && absX === 0 && absY === 0) continue;
    candidates.push({ windowId, title, x: absX, y: absY, width, height, area: width * height, titledMatch });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.titledMatch !== b.titledMatch) return a.titledMatch ? -1 : 1;
    return b.area - a.area;
  });
  const best = candidates[0];
  return clampRegion(best, root, false);
}

/**
 * Resolves the concrete capture backend for {@code platform} and {@code clock}.
 * Keeps Linux real-time default on {@code x11grab}; selects {@code framebuffer} on macOS/Windows and for fixed-timestep.
 */
export function resolveRecordingBackend(
  backend: RecordingBackend,
  clock: RecordingClock,
  platform: NodeJS.Platform,
): ResolvedRecordingBackend {
  if (backend === 'x11grab') {
    if (platform !== 'linux') {
      throw new CalciteError(
        'unsupported_platform',
        `x11grab recording only works on Linux X11/Xvfb (not ${platform}); use backend "framebuffer" (or "auto")`,
      );
    }
    if (clock === 'fixed') {
      throw new CalciteError(
        'bad_request',
        'Fixed-timestep clock ("fixed") requires backend "framebuffer" (x11grab samples by wall-clock time)',
      );
    }
    return 'x11grab';
  }
  if (backend === 'framebuffer') {
    return 'framebuffer';
  }
  // backend === 'auto'
  if (platform === 'linux' && clock === 'realtime') {
    return 'x11grab';
  }
  return 'framebuffer';
}

/** Maps H.264/HEVC CRF (0-51, lower is sharper) to Apple VideoToolbox -q:v (1-100, higher is sharper). */
export function crfToVideoToolboxQuality(crf: number): number {
  return Math.max(1, Math.min(100, Math.round(100 - crf * 1.75)));
}

/** Queries available video encoders from {@code ffmpeg -encoders} (cached per binary path). */
export async function detectAvailableEncoders(ffmpegBin: string): Promise<Set<string>> {
  const cached = encoderCache.get(ffmpegBin);
  if (cached) return cached;
  const set = new Set<string>();
  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-encoders'], { timeout: 5_000 });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*V\S+\s+(\S+)/.exec(line);
      if (m) set.add(m[1]);
    }
  } catch {
    // Best effort; callers fall back to libx264 when empty
  }
  encoderCache.set(ffmpegBin, set);
  return set;
}

/**
 * Picks the video encoder for the framebuffer backend.
 * On macOS prefers hardware VideoToolbox ({@code h264_videotoolbox}, or {@code hevc_videotoolbox} when requested or
 * above H.264's 4096x2304 ceiling), falling back cleanly to {@code libx264}.
 */
export function resolveFramebufferEncoder(opts: {
  platform: NodeJS.Platform;
  codec: RecordingCodec;
  width: number;
  height: number;
  availableEncoders?: ReadonlySet<string>;
}): string {
  const { platform, codec, width, height, availableEncoders } = opts;
  const has = (enc: string) => !availableEncoders || availableEncoders.size === 0 || availableEncoders.has(enc);

  if (codec === 'h264_videotoolbox' || codec === 'hevc_videotoolbox' || codec === 'libx264' || codec === 'libx265') {
    return codec;
  }

  if (platform === 'darwin') {
    if (codec === 'hevc') {
      if (has('hevc_videotoolbox')) return 'hevc_videotoolbox';
      if (has('libx265')) return 'libx265';
      return 'libx264';
    }
    if (codec === 'h264') {
      if (has('h264_videotoolbox')) return 'h264_videotoolbox';
      return 'libx264';
    }
    // codec === 'auto': Apple h264_videotoolbox caps at 4096x2304; use hevc_videotoolbox or software fallback above that.
    const exceedsH264Vt = width > 4096 || height > 2304;
    if (exceedsH264Vt) {
      if (has('hevc_videotoolbox')) return 'hevc_videotoolbox';
      if (has('libx265')) return 'libx265';
      return 'libx264';
    }
    if (has('h264_videotoolbox')) return 'h264_videotoolbox';
    if (has('hevc_videotoolbox')) return 'hevc_videotoolbox';
    return 'libx264';
  }

  if (codec === 'hevc') {
    return has('libx265') ? 'libx265' : 'libx264';
  }
  return 'libx264';
}

/** Builds ffmpeg command-line arguments for Linux X11/Xvfb capture. */
export function buildFfmpegArgs(params: {
  display: string;
  region: RecordingRegion;
  output: string;
  fps: number;
  crf: number;
  cursor: boolean;
  preset?: string;
  threads?: number;
}): string[] {
  // Use ultrafast + capped threads at high frame rates so encoding does not starve llvmpipe software GL.
  const preset = params.preset ?? (params.fps >= 45 ? 'ultrafast' : 'veryfast');
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'warning',
    '-f',
    'x11grab',
    '-draw_mouse',
    params.cursor ? '1' : '0',
    '-framerate',
    String(params.fps),
    '-video_size',
    `${params.region.width}x${params.region.height}`,
    '-i',
    `${params.display}+${params.region.x},${params.region.y}`,
    '-c:v',
    'libx264',
    '-preset',
    preset,
    '-threads',
    String(params.threads ?? 4),
    '-crf',
    String(params.crf),
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    params.output,
  ];
}

/** Builds ffmpeg command-line arguments for the cross-platform OpenGL framebuffer rawvideo TCP stream. */
export function buildFramebufferFfmpegArgs(params: {
  port: number;
  width: number;
  height: number;
  output: string;
  fps: number;
  crf: number;
  encoder: string;
  clock: RecordingClock;
  preset?: string;
  threads?: number;
}): string[] {
  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'warning',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-video_size',
    `${params.width}x${params.height}`,
    '-framerate',
    String(params.fps),
    '-i',
    `tcp://127.0.0.1:${params.port}`,
    // OpenGL glReadPixels origin is bottom-left; vflip flips line pointers in-place inside ffmpeg.
    '-vf',
    'vflip',
    '-c:v',
    params.encoder,
  ];

  if (params.encoder === 'h264_videotoolbox' || params.encoder === 'hevc_videotoolbox') {
    args.push('-q:v', String(crfToVideoToolboxQuality(params.crf)));
    args.push('-allow_sw', '1');
    if (params.clock === 'realtime') {
      args.push('-realtime', 'true');
    }
    if (params.encoder === 'hevc_videotoolbox') {
      args.push('-tag:v', 'hvc1');
    }
    args.push('-pix_fmt', 'yuv420p', '-color_range', 'tv');
  } else if (params.encoder === 'libx265') {
    const preset = params.preset ?? (params.fps >= 45 ? 'ultrafast' : 'veryfast');
    args.push(
      '-preset',
      preset,
      ...(params.threads ? ['-threads', String(params.threads)] : []),
      '-crf',
      String(params.crf),
      '-tag:v',
      'hvc1',
      '-pix_fmt',
      'yuv420p',
    );
  } else {
    const preset = params.preset ?? (params.fps >= 45 ? 'ultrafast' : 'veryfast');
    args.push('-preset', preset, '-threads', String(params.threads ?? 4), '-crf', String(params.crf), '-pix_fmt', 'yuv420p');
  }

  args.push('-movflags', '+faststart', params.output);
  return args;
}

/** Parses rational frame rates like "60/1" or "30000/1001". */
export function parseFrameRate(rate: unknown): number | undefined {
  if (typeof rate !== 'string' || !rate.trim()) return undefined;
  const parts = rate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return Math.round((num / den) * 100) / 100;
    return undefined;
  }
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Resolves the capture region on {@code display} via xwininfo, falling back to 1280x720 when unavailable. */
export async function detectCaptureRegion(display: string, fullScreen: boolean): Promise<RecordingRegion> {
  const fallbackRoot = { width: 1280, height: 720 };
  const xwininfo = which('xwininfo');
  if (!xwininfo) {
    return clampRegion({ x: 0, y: 0, ...fallbackRoot }, fallbackRoot, true);
  }
  const env = { ...process.env, DISPLAY: display };
  let root: { width: number; height: number };
  try {
    const { stdout } = await execFileAsync(xwininfo, ['-root'], { env, timeout: 5_000 });
    root = parseRootGeometry(stdout) ?? fallbackRoot;
  } catch {
    return clampRegion({ x: 0, y: 0, ...fallbackRoot }, fallbackRoot, true);
  }
  if (fullScreen) {
    return clampRegion({ x: 0, y: 0, ...root }, root, true);
  }
  try {
    const { stdout } = await execFileAsync(xwininfo, ['-root', '-tree'], { env, timeout: 5_000 });
    const win = parseWindowGeometry(stdout, root);
    if (win) return win;
  } catch {
    // Fall back to full root screen
  }
  return clampRegion({ x: 0, y: 0, ...root }, root, true);
}

/** Reads container/stream metadata via ffprobe when available. */
export async function probeVideoFile(
  filePath: string,
  ffprobeBin = which('ffprobe'),
): Promise<Omit<RecordingResult, 'path' | 'durationMs'> & { durationMs?: number }> {
  const result: Omit<RecordingResult, 'path' | 'durationMs'> & { durationMs?: number } = {};
  try {
    const info = await stat(filePath);
    result.bytes = info.size;
  } catch {
    return result;
  }
  if (!ffprobeBin) return result;
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,avg_frame_rate,nb_frames,duration',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 10_000 },
    );
    const parsed = JSON.parse(stdout) as { streams?: Record<string, unknown>[] };
    const stream = parsed.streams?.[0];
    if (stream) {
      if (typeof stream.width === 'number') result.width = stream.width;
      if (typeof stream.height === 'number') result.height = stream.height;
      result.fps = parseFrameRate(stream.avg_frame_rate);
      const frames = Number(stream.nb_frames);
      if (Number.isFinite(frames) && frames > 0) result.frames = frames;
      const dur = Number(stream.duration);
      if (Number.isFinite(dur) && dur > 0) result.durationMs = Math.round(dur * 1000);
    }
  } catch {
    // ffprobe metadata is best-effort
  }
  return result;
}

export interface ProbeRecordStartArgs {
  fps: number;
  clock: RecordingClock;
  width?: number;
  height?: number;
  scale?: RecordingScale;
  maxFrames?: number;
  pace?: boolean;
}

export interface ProbeRecordStartResult {
  port: number;
  width: number;
  height: number;
  framebufferWidth: number;
  framebufferHeight: number;
  windowWidth: number;
  windowHeight: number;
  scaleFactor: number;
  fps: number;
  clock: RecordingClock;
}

export interface ProbeRecordStopResult {
  firstVirtualTimeNanos?: string;
  lastVirtualTimeNanos?: string;
  frameStartLead?: number;
  limiterChanged?: boolean;
  capturedFrames: number;
  writtenFrames: number;
  droppedFrames: number;
  width: number;
  height: number;
  fps: number;
  clock: RecordingClock;
  error?: string;
}

export interface RecorderHost {
  readonly gameDir: string;
  readonly platform?: NodeJS.Platform;
  getDisplay(): string | undefined;
  isHeadless(): boolean;
  isRenderDisabled(): Promise<boolean>;
  setRender(enabled: boolean): Promise<void>;
  /** Probe hooks for the cross-platform framebuffer backend. */
  startProbeRecording?: (args: ProbeRecordStartArgs) => Promise<ProbeRecordStartResult>;
  stopProbeRecording?: () => Promise<ProbeRecordStopResult>;
  /** Overridable hooks for deterministic unit tests. */
  findBinary?: (name: string) => string | null;
  detectEncoders?: (ffmpegBin: string) => Promise<Set<string>>;
  detectRegion?: (display: string, fullScreen: boolean) => Promise<RecordingRegion>;
  spawnProcess?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  probeFile?: (filePath: string) => Promise<Omit<RecordingResult, 'path' | 'durationMs'> & { durationMs?: number }>;
}

interface ActiveSession {
  child: ChildProcess;
  output: string;
  backend: ResolvedRecordingBackend;
  clock: RecordingClock;
  encoder: string;
  fps: number;
  crf: number;
  cursor: boolean;
  display?: string;
  region: RecordingRegion;
  framebufferWidth?: number;
  framebufferHeight?: number;
  windowWidth?: number;
  windowHeight?: number;
  scaleFactor?: number;
  maxFrames?: number;
  startedAt: number;
  restoreRender: boolean;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  exitPromise: Promise<number | null>;
}

interface ValidatedRecordOptions {
  fps: number;
  crf: number;
  cursor: boolean;
  fullScreen: boolean;
  preset?: string;
  threads?: number;
  warmupMs: number;
  backend: RecordingBackend;
  clock: RecordingClock;
  codec: RecordingCodec;
  width?: number;
  height?: number;
  scale?: RecordingScale;
  pace: boolean;
}

function validateRecordOptions(opts: RecordOptions): ValidatedRecordOptions {
  const fps = opts.fps ?? DEFAULT_FPS;
  if (!Number.isInteger(fps) || fps < 1 || fps > 120) {
    throw new CalciteError('bad_request', `fps must be an integer between 1 and 120 (got ${fps})`);
  }
  const crf = opts.crf ?? DEFAULT_CRF;
  if (!Number.isInteger(crf) || crf < 0 || crf > 51) {
    throw new CalciteError('bad_request', `crf must be an integer between 0 and 51 (got ${crf})`);
  }
  const warmupMs = opts.warmupMs ?? DEFAULT_WARMUP_MS;
  if (!Number.isFinite(warmupMs) || warmupMs < 0 || warmupMs > 10_000) {
    throw new CalciteError('bad_request', `warmupMs must be between 0 and 10000 (got ${warmupMs})`);
  }
  const backend = opts.backend ?? 'auto';
  if (!VALID_BACKENDS.has(backend)) {
    throw new CalciteError('bad_request', `backend must be "auto", "framebuffer" or "x11grab" (got ${backend})`);
  }
  if (opts.threads !== undefined && (!Number.isInteger(opts.threads) || opts.threads < 1 || opts.threads > 128)) {
    throw new CalciteError('bad_request', 'threads must be an integer between 1 and 128');
  }
  if (opts.pace !== undefined && typeof opts.pace !== 'boolean') throw new CalciteError('bad_request', 'pace must be boolean');
  const clock = opts.clock ?? 'realtime';
  if (!VALID_CLOCKS.has(clock)) {
    throw new CalciteError('bad_request', `clock must be "realtime" or "fixed" (got ${clock})`);
  }
  const codec = opts.codec ?? 'auto';
  if (!VALID_CODECS.has(codec)) {
    throw new CalciteError('bad_request', `unsupported codec "${codec}"`);
  }
  if (opts.width !== undefined && (!Number.isInteger(opts.width) || opts.width < 2 || opts.width > 7680)) {
    throw new CalciteError('bad_request', `width must be an integer between 2 and 7680 (got ${opts.width})`);
  }
  if (opts.height !== undefined && (!Number.isInteger(opts.height) || opts.height < 2 || opts.height > 4320)) {
    throw new CalciteError('bad_request', `height must be an integer between 2 and 4320 (got ${opts.height})`);
  }
  if (opts.scale !== undefined && opts.scale !== 'native' && opts.scale !== 'logical') {
    if (typeof opts.scale !== 'number' || !Number.isFinite(opts.scale) || opts.scale <= 0 || opts.scale > 4) {
      throw new CalciteError('bad_request', `scale must be "native", "logical" or a number in (0, 4] (got ${String(opts.scale)})`);
    }
  }
  return {
    fps,
    crf,
    cursor: opts.cursor ?? true,
    fullScreen: opts.fullScreen ?? false,
    preset: opts.preset,
    threads: opts.threads,
    warmupMs,
    backend,
    clock,
    codec,
    width: opts.width,
    height: opts.height,
    scale: opts.scale,
    pace: opts.pace ?? true,
  };
}

/** Manages one active video recording attached to a Calcite client (cross-platform framebuffer PBO or Linux x11grab). */
export class VideoRecorder {
  private active: ActiveSession | null = null;
  private starting = false;
  private stopping: Promise<RecordingResult> | null = null;

  constructor(private readonly host: RecorderHost) {}

  status(): RecordingStatus | null {
    const s = this.active;
    if (!s || s.exited) return null;
    return this.toStatus(s);
  }

  private toStatus(s: ActiveSession): RecordingStatus {
    return {
      output: s.output,
      pid: s.child.pid ?? 0,
      fps: s.fps,
      crf: s.crf,
      cursor: s.cursor,
      backend: s.backend,
      clock: s.clock,
      encoder: s.encoder,
      ...(s.display !== undefined ? { display: s.display } : {}),
      region: s.region,
      ...(s.framebufferWidth !== undefined ? { framebufferWidth: s.framebufferWidth } : {}),
      ...(s.framebufferHeight !== undefined ? { framebufferHeight: s.framebufferHeight } : {}),
      ...(s.windowWidth !== undefined ? { windowWidth: s.windowWidth } : {}),
      ...(s.windowHeight !== undefined ? { windowHeight: s.windowHeight } : {}),
      ...(s.scaleFactor !== undefined ? { scaleFactor: s.scaleFactor } : {}),
      startedAt: s.startedAt,
      elapsedMs: Math.max(0, Date.now() - s.startedAt),
    };
  }

  async start(opts: RecordOptions = {}): Promise<RecordingStatus> {
    return this.startInternal(opts);
  }

  /** Records an exact number of frames under the fixed-timestep clock and waits for clean MP4 finalization. */
  async recordFixedClip(durationMs: number, opts: RecordOptions = {}): Promise<RecordingResult> {
    const fps = opts.fps ?? DEFAULT_FPS;
    const targetFrames = Math.max(1, Math.round((durationMs / 1000) * fps));
    await this.startInternal({ ...opts, clock: 'fixed' }, targetFrames);
    const session = this.active;
    if (!session) {
      throw new CalciteError('record_failed', 'Recording ended unexpectedly before starting');
    }
    const maxWaitMs = Math.max(60_000, durationMs * 10 + 30_000);
    try {
      // Wait for probe to auto-flush targetFrames -> close TCP socket -> ffmpeg finishes encoding and exits.
      const exited = await waitExit(session.exitPromise, maxWaitMs);
      if (!exited) {
        throw new CalciteError('timeout', `Fixed-timestep clip (${targetFrames} frames) did not finish within ${maxWaitMs}ms`);
      }
      return await this.stop();
    } catch (err) {
      await this.stopIfActive();
      throw err;
    }
  }

  private async startInternal(opts: RecordOptions, maxFrames?: number): Promise<RecordingStatus> {
    if (this.starting || (this.active && !this.active.exited)) {
      throw new CalciteError('already_recording', `Already recording${this.active ? ` to ${this.active.output}` : ''}`);
    }
    this.starting = true;
    const renderState = { restore: false };
    try {
      // If a previous session's ffmpeg exited unexpectedly, inherit its render-restore ownership and stop any probe session.
      if (this.active?.exited) {
        const stale = this.active;
        this.active = null;
        renderState.restore = stale.restoreRender;
        if (stale.backend === 'framebuffer' && this.host.stopProbeRecording) {
          await this.host.stopProbeRecording().catch(() => undefined);
        }
      }

      if (this.host.isHeadless()) {
        throw new CalciteError('headless', 'Recording needs a renderer; start the client with render "on-demand" or "always"');
      }

      const parsed = validateRecordOptions(opts);
      const platform = this.host.platform ?? process.platform;
      const backend = resolveRecordingBackend(parsed.backend, parsed.clock, platform);

      const findBin = this.host.findBinary ?? which;
      const ffmpeg = findBin('ffmpeg');
      if (!ffmpeg) {
        throw new CalciteError('missing_dependency', 'ffmpeg is not installed or not on PATH');
      }

      const output = resolve(opts.output || join(this.host.gameDir, 'recordings', `calcite-${Date.now()}.mp4`));
      await mkdir(dirname(output), { recursive: true });

      if (backend === 'x11grab') {
        return await this.startX11Grab(ffmpeg, output, parsed, renderState);
      }
      return await this.startFramebuffer(ffmpeg, output, parsed, platform, maxFrames, renderState);
    } catch (err) {
      if (renderState.restore && !this.active) {
        renderState.restore = false;
        await this.host.setRender(false).catch(() => undefined);
      }
      throw err;
    } finally {
      this.starting = false;
    }
  }

  private async startX11Grab(
    ffmpeg: string,
    output: string,
    parsed: ValidatedRecordOptions,
    renderState: { restore: boolean },
  ): Promise<RecordingStatus> {
    const display = this.host.getDisplay();
    if (!display) {
      throw new CalciteError('no_display', 'No X11 DISPLAY is attached to this client');
    }

    const detect = this.host.detectRegion ?? detectCaptureRegion;
    const region = await detect(display, parsed.fullScreen);

    if (await this.host.isRenderDisabled()) {
      await this.host.setRender(true);
      renderState.restore = true;
      if (parsed.warmupMs > 0) await new Promise((r) => setTimeout(r, parsed.warmupMs));
    }

    const args = buildFfmpegArgs({
      display,
      region,
      output,
      fps: parsed.fps,
      crf: parsed.crf,
      cursor: parsed.cursor,
      preset: parsed.preset,
      threads: parsed.threads,
    });
    const env = { ...process.env, DISPLAY: display };
    const session = await this.spawnFfmpeg(ffmpeg, args, env, {
      output,
      backend: 'x11grab',
      clock: 'realtime',
      encoder: 'libx264',
      fps: parsed.fps,
      crf: parsed.crf,
      cursor: parsed.cursor,
      display,
      region,
      restoreRender: renderState.restore,
    });

    log.info(`recording started [x11grab] (${region.width}x${region.height}@${parsed.fps}fps on ${display} -> ${output})`);
    return this.toStatus(session);
  }

  private async startFramebuffer(
    ffmpeg: string,
    output: string,
    parsed: ValidatedRecordOptions,
    platform: NodeJS.Platform,
    maxFrames: number | undefined,
    renderState: { restore: boolean },
  ): Promise<RecordingStatus> {
    if (!this.host.startProbeRecording || !this.host.stopProbeRecording) {
      throw new CalciteError('unsupported', 'Framebuffer recording requires a connected game probe');
    }

    if (await this.host.isRenderDisabled()) {
      await this.host.setRender(true);
      renderState.restore = true;
      if (parsed.warmupMs > 0) await new Promise((r) => setTimeout(r, parsed.warmupMs));
    }

    const probeStarted = await this.host.startProbeRecording({
      fps: parsed.fps,
      clock: parsed.clock,
      ...(parsed.width !== undefined ? { width: parsed.width } : {}),
      ...(parsed.height !== undefined ? { height: parsed.height } : {}),
      ...(parsed.scale !== undefined ? { scale: parsed.scale } : {}),
      ...(maxFrames !== undefined && maxFrames > 0 ? { maxFrames } : {}),
      pace: parsed.pace,
    });

    let encoder: string;
    let session: ActiveSession;
    try {
      const detectEnc = this.host.detectEncoders ?? detectAvailableEncoders;
      const availableEncoders = await detectEnc(ffmpeg);
      encoder = resolveFramebufferEncoder({
        platform,
        codec: parsed.codec,
        width: probeStarted.width,
        height: probeStarted.height,
        availableEncoders,
      });

      const args = buildFramebufferFfmpegArgs({
        port: probeStarted.port,
        width: probeStarted.width,
        height: probeStarted.height,
        output,
        fps: parsed.fps,
        crf: parsed.crf,
        encoder,
        clock: parsed.clock,
        preset: parsed.preset,
        threads: parsed.threads,
      });

      const region: RecordingRegion = {
        x: 0,
        y: 0,
        width: probeStarted.width,
        height: probeStarted.height,
        fullScreen: false,
      };

      session = await this.spawnFfmpeg(
        ffmpeg,
        args,
        { ...process.env },
        {
          output,
          backend: 'framebuffer',
          clock: parsed.clock,
          encoder,
          fps: parsed.fps,
          crf: parsed.crf,
          cursor: false,
          display: this.host.getDisplay(),
          region,
          framebufferWidth: probeStarted.framebufferWidth,
          framebufferHeight: probeStarted.framebufferHeight,
          windowWidth: probeStarted.windowWidth,
          windowHeight: probeStarted.windowHeight,
          scaleFactor: probeStarted.scaleFactor,
          maxFrames,
          restoreRender: renderState.restore,
        },
      );
    } catch (err) {
      await this.host.stopProbeRecording().catch(() => undefined);
      throw err;
    }

    log.info(
      `recording started [framebuffer/${parsed.clock}/${encoder}] (${probeStarted.width}x${probeStarted.height}@${parsed.fps}fps, fb=${probeStarted.framebufferWidth}x${probeStarted.framebufferHeight}, scale=${probeStarted.scaleFactor}x -> ${output})`,
    );
    return this.toStatus(session);
  }

  private async spawnFfmpeg(
    ffmpeg: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    meta: Omit<ActiveSession, 'child' | 'startedAt' | 'stderr' | 'exited' | 'exitCode' | 'exitPromise'>,
  ): Promise<ActiveSession> {
    const spawnFn =
      this.host.spawnProcess ?? ((cmd, spawnArgs, spawnEnv) => spawn(cmd, spawnArgs, { env: spawnEnv, stdio: ['pipe', 'ignore', 'pipe'] }));

    let child: ChildProcess;
    try {
      child = spawnFn(ffmpeg, args, env);
    } catch (err) {
      throw new CalciteError('record_failed', `Failed to start ffmpeg: ${(err as Error).message}`);
    }

    const session: ActiveSession = {
      ...meta,
      child,
      startedAt: Date.now(),
      stderr: '',
      exited: false,
      exitCode: null,
      exitPromise: Promise.resolve(null),
    };

    // Absorb asynchronous EPIPE errors on stdin when ffmpeg closes its input before we send 'q'.
    child.stdin?.on('error', () => undefined);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      session.stderr = (session.stderr + chunk).slice(-MAX_STDERR);
    });

    session.exitPromise = new Promise<number | null>((resolveExit) => {
      const done = (code: number | null) => {
        if (session.exited) return;
        session.exited = true;
        session.exitCode = code;
        resolveExit(code);
      };
      child.once('exit', (code) => done(code));
      child.once('error', (err) => {
        session.stderr = (session.stderr + `\n${err.message}`).slice(-MAX_STDERR);
        done(1);
      });
    });

    // Catch immediate startup failures (bad display, missing encoder, permission denied).
    // Note: for very short fixed-timestep clips, ffmpeg may legitimately finish with code 0 within STARTUP_CHECK_MS.
    await waitExit(session.exitPromise, STARTUP_CHECK_MS);

    if (session.exited && !(session.maxFrames && session.exitCode === 0)) {
      const detail = session.stderr.trim();
      throw new CalciteError('record_failed', `ffmpeg exited immediately (code ${session.exitCode ?? '?'})${detail ? `: ${detail}` : ''}`);
    }

    this.active = session;
    return session;
  }

  async stop(): Promise<RecordingResult> {
    if (this.stopping) return this.stopping;
    const session = this.active;
    if (!session) {
      throw new CalciteError('not_recording', 'No video recording is currently running');
    }
    this.stopping = this.finish(session);
    try {
      return await this.stopping;
    } finally {
      this.stopping = null;
    }
  }

  /** Stops an active recording silently if one is running (used during client shutdown/reconnect). */
  async stopIfActive(): Promise<void> {
    if (!this.active && !this.stopping) return;
    try {
      await this.stop();
    } catch (err) {
      log.warn(`failed to stop active recording during cleanup: ${(err as Error).message}`);
    }
  }

  private async finish(session: ActiveSession): Promise<RecordingResult> {
    let probeSummary: ProbeRecordStopResult | undefined;
    let probeStopErr: Error | undefined;
    try {
      if (session.backend === 'framebuffer') {
        // Tell the probe to restore the clock, flush all in-flight PBO frames, and close the TCP stream (clean EOF).
        if (this.host.stopProbeRecording) {
          try {
            probeSummary = await this.host.stopProbeRecording();
          } catch (err) {
            probeStopErr = err instanceof Error ? err : new Error(String(err));
          }
        }
        if (!session.exited) {
          const exitedOnEof = await waitExit(session.exitPromise, FB_EOF_GRACE_MS);
          if (!exitedOnEof) {
            await terminateFfmpeg(session);
          }
        }
      } else if (!session.exited) {
        await terminateFfmpeg(session);
      }

      if (probeSummary?.error) {
        throw new CalciteError('record_failed', `Probe recording failed: ${probeSummary.error}`);
      }
      if (probeStopErr) {
        throw new CalciteError('record_failed', `Failed to stop probe recording: ${probeStopErr.message}`);
      }
      if (session.exitCode !== null && session.exitCode !== 0) {
        const detail = session.stderr.trim();
        throw new CalciteError('record_failed', `ffmpeg exited with code ${session.exitCode}${detail ? `: ${detail}` : ''}`);
      }

      const wallDurationMs = Math.max(0, Date.now() - session.startedAt);
      const probe = this.host.probeFile ?? ((p: string) => probeVideoFile(p));
      const meta = await probe(session.output);
      if (meta.bytes === undefined || meta.bytes <= 0) {
        const detail = session.stderr.trim();
        throw new CalciteError('record_failed', `Recording produced no output file (${session.output})${detail ? `: ${detail}` : ''}`);
      }

      const finalFrames = meta.frames ?? probeSummary?.writtenFrames;
      if (session.maxFrames !== undefined) {
        if (probeSummary && probeSummary.droppedFrames > 0) {
          throw new CalciteError(
            'record_failed',
            `Fixed-timestep clip dropped ${probeSummary.droppedFrames} frame(s) out of ${session.maxFrames}`,
          );
        }
        if (finalFrames === undefined || finalFrames < session.maxFrames) {
          throw new CalciteError(
            'record_failed',
            `Fixed-timestep clip produced only ${finalFrames ?? 0} of ${session.maxFrames} expected frames`,
          );
        }
      }

      const result: RecordingResult = {
        path: session.output,
        durationMs: meta.durationMs ?? wallDurationMs,
        backend: session.backend,
        clock: session.clock,
        encoder: session.encoder,
        ...(meta.fps !== undefined ? { fps: meta.fps } : {}),
        ...(finalFrames !== undefined ? { frames: finalFrames } : {}),
        ...(meta.width !== undefined ? { width: meta.width } : {}),
        ...(meta.height !== undefined ? { height: meta.height } : {}),
        bytes: meta.bytes,
        ...(probeSummary !== undefined ? { droppedFrames: probeSummary.droppedFrames } : {}),
        ...(probeSummary?.firstVirtualTimeNanos !== undefined
          ? {
              firstVirtualTimeNanos: probeSummary.firstVirtualTimeNanos,
              lastVirtualTimeNanos: probeSummary.lastVirtualTimeNanos,
              frameStartLead: probeSummary.frameStartLead,
              limiterChanged: probeSummary.limiterChanged,
            }
          : {}),
      };
      log.info(
        `recording stopped [${session.backend}/${session.clock}] (${result.path}, ${result.durationMs}ms, ${result.bytes ?? 0} bytes)`,
      );
      return result;
    } finally {
      if (this.active === session) this.active = null;
      if (session.restoreRender) {
        await this.host.setRender(false).catch(() => undefined);
      }
    }
  }
}

async function terminateFfmpeg(session: ActiveSession): Promise<void> {
  // Sending 'q' to ffmpeg stdin flushes buffered frames and finalizes the MP4 moov atom cleanly.
  try {
    if (session.child.stdin && !session.child.stdin.destroyed && session.child.stdin.writable) {
      session.child.stdin.write('q\n');
      session.child.stdin.end();
    }
  } catch {
    // fall through to signal
  }
  const exitedAfterQ = await waitExit(session.exitPromise, STOP_GRACE_MS);
  if (!exitedAfterQ) {
    session.child.kill('SIGINT');
    const exitedAfterInt = await waitExit(session.exitPromise, STOP_TERM_MS);
    if (!exitedAfterInt) {
      session.child.kill('SIGTERM');
      const exitedAfterTerm = await waitExit(session.exitPromise, STOP_TERM_MS);
      if (!exitedAfterTerm) {
        session.child.kill('SIGKILL');
        await waitExit(session.exitPromise, 2_000);
      }
    }
  }
}

async function waitExit(promise: Promise<number | null>, timeoutMs: number): Promise<boolean> {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(() => {
        done = true;
      }),
      new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return done;
}
