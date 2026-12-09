import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { createSystemGpuProbe, renderNvidiaHeadlessXorgConf, resolveGpuPlan, type GpuPlan, type GpuSystemProbe } from './gpu.js';
import { logger } from './log.js';
import { CalciteError, type GpuMode, type GpuStatus } from './types.js';

const execFileAsync = promisify(execFile);
const log = logger('display');

export interface DisplayLease {
  /** Environment variables the game needs (DISPLAY, VirtualGL, or software GL). */
  env: Record<string, string>;
  /** Inherited environment variables to clear before launching the game (e.g. software GL overrides in GPU mode). */
  unsetEnv?: string[];
  /** Optional command wrapper prepended before launching HeadlessMC/game (e.g. [vglrun, '-d', 'egl0']). */
  commandPrefix?: string[];
  /** True when Calcite targets an Xvfb (HeadlessMC must then be told to check for it). */
  virtual: boolean;
  /** Resolved GPU backend and device metadata (live GL_RENDERER/GL_VENDOR populated once the probe connects). */
  gpu: GpuStatus;
  /** Non-fatal GPU / display notice (e.g. older VirtualGL version or --gpu passed on non-Linux). */
  warning?: string;
  release(): void;
}

export interface AcquireDisplayOptions {
  width?: number;
  height?: number;
  forceVirtual?: boolean;
  /** Linux GPU mode: "auto" (default), "off", a DRI/EGL device, vendor/index, or "xorg[:<target>]". */
  gpu?: GpuMode;
  /** Injectable system probe for deterministic unit tests. */
  gpuProbe?: GpuSystemProbe;
}

export function which(binary: string): string | null {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, binary);
    if (existsSync(p)) return p;
  }
  return null;
}

/** True when a GPU device node exists (Linux); otherwise Mesa software rendering is used. */
export function hasGpu(): boolean {
  if (process.platform !== 'linux') return true;
  try {
    return readdirSync('/dev/dri').some((f) => f.startsWith('renderD') || f.startsWith('card'));
  } catch {
    return false;
  }
}

const libCache = new Map<string, boolean>();

/** True when a shared library (e.g. "libEGL.so.1") is present on LD_LIBRARY_PATH or standard Linux library directories. */
export function hasSharedLib(name: string): boolean {
  const ldPaths = (process.env.LD_LIBRARY_PATH || '').split(delimiter).filter(Boolean);
  if (ldPaths.some((d) => existsSync(join(d, name)))) return true;
  const cached = libCache.get(name);
  if (cached !== undefined) return cached;
  const dirs = ['/usr/lib64', '/usr/lib', '/lib64', '/lib', '/usr/local/lib', '/usr/local/lib64'];
  for (const base of ['/usr/lib', '/lib']) {
    try {
      for (const d of readdirSync(base)) if (d.includes('-linux-gnu')) dirs.push(join(base, d));
    } catch {
      // not there
    }
  }
  const found = dirs.some((d) => existsSync(join(d, name)));
  libCache.set(name, found);
  return found;
}

const SOFTWARE_GL_ENV: Readonly<Record<string, string>> = {
  LIBGL_ALWAYS_SOFTWARE: '1',
  GALLIUM_DRIVER: 'llvmpipe',
};

const GPU_CLEAR_ENV = ['LIBGL_ALWAYS_SOFTWARE', 'GALLIUM_DRIVER', 'MESA_LOADER_DRIVER_OVERRIDE', 'SDL_VIDEO_FORCE_EGL'];
const SOFTWARE_CLEAR_ENV = ['VGL_DISPLAY', 'VGL_LOGO'];
const VULKAN_CLEAR_ENV = ['VK_DRIVER_FILES', 'VK_ICD_FILENAMES'];

/** Applies a {@link DisplayLease}'s env additions and removals on top of {@code base}. */
export function applyDisplayEnv(base: NodeJS.ProcessEnv, lease?: DisplayLease | null): NodeJS.ProcessEnv {
  if (!lease) return { ...base };
  const unset = new Set(lease.unsetEnv ?? []);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (!unset.has(k)) out[k] = v;
  }
  return Object.assign(out, lease.env);
}

/** True while a spawned child process has neither exited normally nor been terminated by a signal. */
export function isProcAlive(proc: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

export interface SharedServerHandle {
  display: string;
  isAlive(): boolean;
  kill(): void;
}

interface SharedPoolEntry {
  handle: SharedServerHandle;
  refs: number;
}

/**
 * Single-flight reference-counted pool for shared display servers (Xvfb or per-GPU headless Xorg).
 * Coalesces concurrent startups, ignores processes killed by signals, and always cleans up when a handle's
 * refcount reaches zero even if the pool slot was replaced.
 */
export class SharedDisplayPool {
  private readonly active = new Map<string, SharedPoolEntry>();
  private readonly pending = new Map<string, Promise<SharedPoolEntry>>();

  async acquire(key: string, start: () => Promise<SharedServerHandle>): Promise<{ display: string; release: () => void }> {
    const existing = this.active.get(key);
    if (existing?.handle.isAlive()) {
      return this.lease(key, existing);
    }
    if (existing) {
      this.active.delete(key);
    }

    let starting = this.pending.get(key);
    if (!starting) {
      starting = start()
        .then((handle) => {
          const entry: SharedPoolEntry = { handle, refs: 0 };
          this.active.set(key, entry);
          return entry;
        })
        .finally(() => {
          this.pending.delete(key);
        });
      this.pending.set(key, starting);
    }
    const entry = await starting;
    return this.lease(key, entry);
  }

  private lease(key: string, entry: SharedPoolEntry): { display: string; release: () => void } {
    entry.refs++;
    let released = false;
    return {
      display: entry.handle.display,
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
        if (entry.refs <= 0) {
          entry.handle.kill();
          if (this.active.get(key) === entry) {
            this.active.delete(key);
          }
        }
      },
    };
  }
}

const displayPool = new SharedDisplayPool();

/** Display numbers in use, including X servers that only listen on an abstract socket (no lock or socket file). */
function displaysInUse(): Set<number> {
  const used = new Set<number>();
  try {
    for (const m of readFileSync('/proc/net/unix', 'utf8').matchAll(/@?\/tmp\/\.X11-unix\/X(\d+)/g)) used.add(Number(m[1]));
  } catch {
    // no procfs
  }
  return used;
}

function freeDisplayNumber(skip: Set<number>): number {
  const used = displaysInUse();
  for (let n = 99; n < 199; n++) {
    if (skip.has(n) || used.has(n)) continue;
    if (!existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) return n;
  }
  throw new Error('No free X display number between :99 and :198');
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

/** Verifies an X11 server has finished InitOutput() and accepts client requests (not merely created its Unix socket). */
async function probeX11Ready(display: string, proc: ChildProcess): Promise<boolean> {
  const probeTool = which('xdpyinfo') ?? which('xwininfo');
  if (probeTool) {
    const args = probeTool.endsWith('xwininfo') ? ['-root'] : [];
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && isProcAlive(proc)) {
      try {
        await execFileAsync(probeTool, args, { env: { ...process.env, DISPLAY: display }, timeout: 2_000 });
        return isProcAlive(proc);
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return false;
  }
  // Without X11 client tools, wait briefly past CreateWellKnownSockets() so early driver/screen init failures surface.
  await new Promise((r) => setTimeout(r, 350));
  return isProcAlive(proc);
}

/** Starts an Xvfb on a free display number; it is killed when this process exits. */
async function startXvfb(width: number, height: number): Promise<SharedServerHandle> {
  const xvfb = which('Xvfb');
  if (!xvfb) {
    throw new CalciteError(
      'missing_dependency',
      'Rendering on a Linux machine without a display needs Xvfb and Mesa: sudo apt install -y xvfb libgl1-mesa-dri libegl1 libegl-mesa0 (or run with --render off)',
    );
  }
  // a display may still be taken without leaving traces we can see; Xvfb then exits and the next number is tried
  const tried = new Set<number>();
  for (let attempt = 0; attempt < 5; attempt++) {
    const n = freeDisplayNumber(tried);
    tried.add(n);
    const proc = spawn(xvfb, [`:${n}`, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp', '-noreset'], { stdio: 'ignore' });
    proc.unref();
    const socket = `/tmp/.X11-unix/X${n}`;
    await waitFor(() => existsSync(socket) || !isProcAlive(proc), 10_000);
    if (isProcAlive(proc) && existsSync(socket)) {
      log.info(`started Xvfb :${n} (${width}x${height})`);
      const onExit = () => proc.kill();
      process.once('exit', onExit);
      return {
        display: `:${n}`,
        isAlive: () => isProcAlive(proc),
        kill: () => {
          process.off('exit', onExit);
          proc.kill();
        },
      };
    }
    proc.kill();
    log.debug(`Xvfb :${n} did not start, trying another display`);
  }
  throw new Error(`Xvfb failed to start (tried displays ${[...tried].map((d) => `:${d}`).join(', ')})`);
}

function readTail(path: string, maxLines = 12): string {
  try {
    const lines = readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.slice(-maxLines).join(' | ');
  } catch {
    return '';
  }
}

/** Starts a headless NVIDIA Xorg server on a free display number using a temporary xorg.conf. */
async function startHeadlessNvidiaXorg(xorgBin: string, busId: string, width: number, height: number): Promise<SharedServerHandle> {
  const workDir = mkdtempSync(join(tmpdir(), 'calcite-xorg-'));
  mkdirSync(workDir, { recursive: true });
  const confPath = join(workDir, 'xorg.conf');
  const logPath = join(workDir, 'xorg.log');
  writeFileSync(confPath, renderNvidiaHeadlessXorgConf(busId, width, height), 'utf8');

  const tried = new Set<number>();
  let lastDetail = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const n = freeDisplayNumber(tried);
    tried.add(n);
    let stderr = '';
    const proc = spawn(xorgBin, [`:${n}`, '-noreset', '-nolisten', 'tcp', '-config', confPath, '-logfile', logPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2048);
    });
    proc.unref();
    const socket = `/tmp/.X11-unix/X${n}`;
    await waitFor(() => existsSync(socket) || !isProcAlive(proc), 10_000);
    if (isProcAlive(proc) && existsSync(socket) && (await probeX11Ready(`:${n}`, proc))) {
      log.info(`started headless NVIDIA Xorg :${n} on ${busId} (${width}x${height})`);
      const cleanup = () => {
        proc.kill();
        rmSync(workDir, { recursive: true, force: true });
      };
      process.once('exit', cleanup);
      return {
        display: `:${n}`,
        isAlive: () => isProcAlive(proc),
        kill: () => {
          process.off('exit', cleanup);
          cleanup();
        },
      };
    }
    proc.kill();
    lastDetail = stderr.trim() || readTail(logPath);
    // Permission / Xwrapper / non-root -config / driver errors will not succeed on another display number.
    if (/only root|permission denied|xf86OpenConsole|cannot open.*tty|no screens found|fatal server error/i.test(lastDetail)) break;
  }
  rmSync(workDir, { recursive: true, force: true });
  const permHint = /only root|permission denied|xf86OpenConsole|cannot open.*tty/i.test(lastDetail)
    ? ' Non-root Xorg cannot load a temporary -config or open a VT; use the rootless VirtualGL EGL backend ("--gpu auto") instead, or pre-start Xorg and pass "--gpu xorg::<display>".'
    : '';
  throw new CalciteError(
    'gpu_unavailable',
    `Headless NVIDIA Xorg failed to start on ${busId}${lastDetail ? `: ${lastDetail}` : ''}.${permHint}`,
  );
}

function gpuStatusFromPlan(plan: GpuPlan, displayOverride?: string): GpuStatus {
  return {
    requested: plan.requested,
    backend: plan.backend,
    ...(plan.device || displayOverride ? { device: plan.device ?? displayOverride } : {}),
    ...(plan.fallbackReason ? { fallbackReason: plan.fallbackReason } : {}),
  };
}

/**
 * Builds the process environment and wrapper command for a resolved {@link GpuPlan} on {@code display}.
 * Separated from process spawning so the display/GPU wiring can be tested deterministically on any platform.
 */
export function buildDisplayWiring(params: {
  plan: GpuPlan;
  display: string;
  virtual: boolean;
  hasLibEgl: boolean;
}): Pick<DisplayLease, 'env' | 'unsetEnv' | 'commandPrefix' | 'virtual' | 'gpu' | 'warning'> {
  const { plan, display, virtual, hasLibEgl } = params;
  const gpu = gpuStatusFromPlan(plan, plan.backend === 'xorg' ? display : undefined);

  if (plan.backend === 'virtualgl') {
    const vglTarget = plan.vglDisplay ?? plan.device ?? 'egl';
    // VirtualGL intercepts OpenGL/GLX (and X11 EGL on 3.1+), but does not proxy Vulkan.
    // On a virtual Xvfb display, blocking hardware Vulkan ICDs keeps Minecraft 26.2+ on the VirtualGL-managed
    // OpenGL path so device selection, x11grab and in-process GL framebuffer capture stay consistent.
    // Clearing SDL_VIDEO_FORCE_EGL steers SDL3 (26.3+) through VirtualGL's well-tested GLX interposer.
    const vulkanIsolation: Record<string, string> = virtual ? { VK_DRIVER_FILES: '/dev/null', VK_ICD_FILENAMES: '/dev/null' } : {};
    return {
      env: { DISPLAY: display, VGL_DISPLAY: vglTarget, VGL_LOGO: '0', ...vulkanIsolation },
      unsetEnv: [...GPU_CLEAR_ENV],
      commandPrefix: plan.vglrunPath ? [plan.vglrunPath, '-d', vglTarget] : undefined,
      virtual,
      gpu,
      ...(plan.warning ? { warning: plan.warning } : {}),
    };
  }

  if (plan.backend === 'xorg') {
    return {
      env: { DISPLAY: display },
      unsetEnv: [...GPU_CLEAR_ENV, ...SOFTWARE_CLEAR_ENV, ...VULKAN_CLEAR_ENV],
      virtual: false,
      gpu: { ...gpu, device: plan.device ?? display },
      ...(plan.warning ? { warning: plan.warning } : {}),
    };
  }

  if (plan.backend === 'software') {
    // Minecraft 26.3+ renders through SDL3 and asks for an sRGB-capable framebuffer, which Xvfb's software GLX
    // never offers; SDL's EGL path provides it. Older versions use GLFW and ignore SDL_VIDEO_FORCE_EGL.
    // Restrict Vulkan ICDs to Lavapipe (or disable hardware ICDs) so `--gpu off` cannot silently use a physical GPU via Vulkan.
    const vkTarget = plan.lavapipeIcd ?? '/dev/null';
    return {
      env: {
        DISPLAY: display,
        ...SOFTWARE_GL_ENV,
        VK_DRIVER_FILES: vkTarget,
        VK_ICD_FILENAMES: vkTarget,
        ...(virtual && hasLibEgl ? { SDL_VIDEO_FORCE_EGL: '1' } : {}),
      },
      unsetEnv: [...SOFTWARE_CLEAR_ENV],
      virtual,
      gpu,
      ...(plan.warning ? { warning: plan.warning } : {}),
    };
  }

  return {
    env: { DISPLAY: display },
    virtual,
    gpu,
    ...(plan.warning ? { warning: plan.warning } : {}),
  };
}

const noRelease = () => undefined;

/**
 * Provides a display (and optional GPU acceleration wrapper) for a rendering client.
 * - Windows / macOS: the native display is used.
 * - Linux with `--gpu xorg[...]`: reuses an existing headless Xorg display or spawns headless NVIDIA Xorg.
 * - Linux without DISPLAY (or forceVirtual / external Xvfb): starts/reuses Xvfb, paired with VirtualGL EGL when a
 *   hardware GPU is available (`--gpu auto` or explicit device), or Mesa llvmpipe software GL (`--gpu off` / fallback).
 * - Linux with a non-virtual DISPLAY and !forceVirtual: reuses it (with VirtualGL or software GL when explicitly requested).
 */
export async function acquireDisplay(opts: AcquireDisplayOptions = {}): Promise<DisplayLease> {
  const probe = opts.gpuProbe ?? createSystemGpuProbe({ which, hasSharedLib });
  const existingDisplay = process.env.DISPLAY || undefined;
  const externalVirtual = Boolean(existingDisplay && /xvfb/i.test(process.env.CALCITE_DISPLAY_KIND || ''));
  const useVirtualDisplay = !existingDisplay || Boolean(opts.forceVirtual) || externalVirtual;

  const plan = resolveGpuPlan({
    gpu: opts.gpu,
    useVirtualDisplay,
    existingDisplay,
    probe,
  });

  if (probe.platform !== 'linux') {
    return {
      env: {},
      virtual: false,
      gpu: gpuStatusFromPlan(plan),
      ...(plan.warning ? { warning: plan.warning } : {}),
      release: noRelease,
    };
  }

  const width = opts.width ?? 1280;
  const height = opts.height ?? 720;

  if (plan.backend === 'xorg') {
    if (plan.xorgExistingDisplay) {
      return {
        ...buildDisplayWiring({ plan, display: plan.xorgExistingDisplay, virtual: false, hasLibEgl: probe.hasSharedLib('libEGL.so.1') }),
        release: noRelease,
      };
    }
    if (!plan.xorgPath || !plan.xorgBusId) {
      throw new CalciteError('gpu_unavailable', 'Headless Xorg plan is missing Xorg path or PCI BusID');
    }
    const { xorgPath, xorgBusId } = plan;
    const xorg = await displayPool.acquire(`xorg:${xorgBusId}`, () => startHeadlessNvidiaXorg(xorgPath, xorgBusId, width, height));
    return {
      ...buildDisplayWiring({ plan, display: xorg.display, virtual: false, hasLibEgl: probe.hasSharedLib('libEGL.so.1') }),
      release: xorg.release,
    };
  }

  if (existingDisplay && !opts.forceVirtual) {
    return {
      ...buildDisplayWiring({
        plan,
        display: existingDisplay,
        virtual: externalVirtual,
        hasLibEgl: probe.hasSharedLib('libEGL.so.1'),
      }),
      release: noRelease,
    };
  }

  const xvfb = await displayPool.acquire('xvfb', () => startXvfb(width, height));
  return {
    ...buildDisplayWiring({
      plan,
      display: xvfb.display,
      virtual: true,
      hasLibEgl: probe.hasSharedLib('libEGL.so.1'),
    }),
    release: xvfb.release,
  };
}
