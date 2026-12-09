import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { CalciteError, type GpuBackend, type GpuMode } from './types.js';

export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'other';

/** One DRM render node discovered under /dev/dri on Linux. */
export interface LinuxGpuDevice {
  /** Render node path, e.g. "/dev/dri/renderD128". */
  renderNode: string;
  /** Basename, e.g. "renderD128". */
  name: string;
  /** Sibling DRM card node for the same PCI device when present in sysfs (e.g. "/dev/dri/card0"). */
  cardNode?: string;
  /** Numeric suffix of renderD<N>, used for stable ordering. */
  nodeNumber: number;
  /** Whether the current user has read+write permission on the render node. */
  accessible: boolean;
  vendor: GpuVendor;
  vendorId?: string;
  deviceId?: string;
  /** Kernel DRM driver from sysfs uevent (e.g. "nvidia", "amdgpu", "i915", "xe", "vgem"). */
  driver?: string;
  /** PCI slot from sysfs uevent (e.g. "0000:01:00.0"). */
  pciSlot?: string;
  /** PCI class from sysfs (e.g. "0x030000" VGA, "0x030200" 3D controller). */
  pciClass?: string;
  /** Dedicated VRAM size in bytes when exposed by sysfs (e.g. amdgpu). */
  vramBytes?: number;
  /** True for discrete GPUs or headless 3D accelerators (preferred over integrated GPUs in auto mode). */
  discrete: boolean;
  /** True only when the kernel driver is a known virtual/software-only DRM node (e.g. vgem, vkms). */
  software: boolean;
  /** True when sysfs device metadata could not be read (e.g. restricted container). */
  metadataUnknown?: boolean;
}

/** One EGL device reported by VirtualGL's `eglinfo -e` (e.g. egl0 -> /dev/dri/card0). */
export interface VirtualGlEglDevice {
  /** VirtualGL EGL device identifier, e.g. "egl0". */
  id: string;
  /** DRI device path reported by EGL_DRM_DEVICE_FILE_EXT (typically "/dev/dri/card0", or absent for software devices). */
  driPath?: string;
  /** True when the EGL device is known to be a software rasterizer (e.g. no DRI path or software renderer). */
  software?: boolean;
}

/** Injectable system probe used by GPU discovery and planning (mocked in unit tests). */
export interface GpuSystemProbe {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  readdir: (path: string) => string[] | null;
  readText: (path: string) => string | null;
  exists: (path: string) => boolean;
  canReadWrite: (path: string) => boolean;
  which: (binary: string) => string | null;
  hasSharedLib: (name: string) => boolean;
  virtualGlVersion: (vglrunPath: string) => string | null;
  /**
   * Lists EGL devices as seen by VirtualGL's own `eglinfo -e`.
   * Returns `null` when VirtualGL's eglinfo is unavailable or failed to run; returns `[]` when it ran and found none.
   */
  virtualGlEglDevices: (vglrunPath: string) => VirtualGlEglDevice[] | null;
}

/** Concrete display / GPU backend decision computed before launching a client. */
export interface GpuPlan {
  requested: GpuMode;
  backend: GpuBackend;
  /** User-facing target device reported in status (e.g. "/dev/dri/renderD128", "egl0", ":100"). */
  device?: string;
  /** Exact argument passed to `vglrun -d` / `VGL_DISPLAY` (e.g. "egl0" or "/dev/dri/card0" — never an unmapped renderD*). */
  vglDisplay?: string;
  /** Matched Linux GPU device when known. */
  gpu?: LinuxGpuDevice;
  /** Path to vglrun when backend === "virtualgl". */
  vglrunPath?: string;
  vglVersion?: string;
  /** Software Vulkan ICD manifest path (Lavapipe) when present, used by `--gpu off` to prevent hardware Vulkan bypass. */
  lavapipeIcd?: string;
  /** Non-fatal warning (e.g. older VirtualGL 3.0-3.1.4 version or --gpu passed on non-Linux). */
  warning?: string;
  /** Reason "auto" fell back to Mesa llvmpipe software rendering. */
  fallbackReason?: string;
  /** Existing X11 display when using "xorg::<display>". */
  xorgExistingDisplay?: string;
  /** Path to Xorg binary when Calcite needs to spawn headless NVIDIA Xorg. */
  xorgPath?: string;
  /** Xorg PCI BusID (decimal, e.g. "PCI:1:0:0") for headless NVIDIA Xorg. */
  xorgBusId?: string;
}

export interface LinuxGpuDiagnostics {
  devices: LinuxGpuDevice[];
  vglrun: string | null;
  vglVersion: string | null;
  vglVersionWarning?: string;
  vglEglDevices: VirtualGlEglDevice[] | null;
  hasLibEgl: boolean;
  eglVendors: string[];
  xorg: string | null;
  autoPlan: GpuPlan;
}

const VENDOR_MAP: Record<string, GpuVendor> = {
  '0x10de': 'nvidia',
  '0x1002': 'amd',
  '0x8086': 'intel',
};

const SOFTWARE_DRIVERS = new Set(['vgem', 'vkms', 'simpledrm', 'evdi', 'udl']);
const PARAVIRT_DRIVERS = new Set(['virtio-pci', 'virtio_gpu', 'vmwgfx', 'qxl', 'bochs', 'bochs-drm', 'cirrus']);
const DISCRETE_VRAM_THRESHOLD = 3 * 1024 * 1024 * 1024; // >2 GiB avoids misclassifying desktop iGPUs with 2 GiB UMA carve-out
const MIN_VGL_EGL_VERSION = [3, 0, 0] as const;
const RECOMMENDED_VGL_VERSION = [3, 1, 5] as const;

const VGLRUN_FALLBACK_PATHS = ['/opt/VirtualGL/bin/vglrun', '/usr/bin/vglrun', '/usr/local/bin/vglrun'];
const EGL_VENDOR_DIRS = ['/usr/share/glvnd/egl_vendor.d', '/etc/glvnd/egl_vendor.d'];
const VULKAN_ICD_DIRS = ['/usr/share/vulkan/icd.d', '/etc/vulkan/icd.d'];

const VIRTUALGL_INSTALL_HINT =
  'Install VirtualGL 3.1.5+ (Debian/Ubuntu: download virtualgl_<ver>_amd64.deb from https://github.com/VirtualGL/virtualgl/releases, run `sudo apt install ./virtualgl_*.deb && sudo /opt/VirtualGL/bin/vglserver_config`; Fedora: `sudo dnf install VirtualGL`; Arch: `sudo pacman -S virtualgl`), or pass `--gpu off` for software rendering.';

const RENDER_PERM_HINT =
  'Grant access to /dev/dri/renderD* (`sudo usermod -aG render,video $USER` and re-login; in Docker pass `--device /dev/dri`), or pass `--gpu off`.';

const SOFTWARE_RENDERER_RE = /llvmpipe|softpipe|swrast|swiftshader|lavapipe|microsoft basic render/i;

/** Returns true when a GL_RENDERER string indicates CPU software rendering rather than a hardware GPU. */
export function isSoftwareRendererName(renderer: string): boolean {
  return SOFTWARE_RENDERER_RE.test(renderer);
}

/** True when {@code gpu} is an explicit hardware request rather than "auto" or "off". */
export function isExplicitGpuMode(gpu: GpuMode): boolean {
  const lower = gpu.toLowerCase();
  return lower !== 'auto' && lower !== 'off';
}

/** True when {@code gpu} targets the headless Xorg fallback ("xorg" or "xorg:..."). */
export function isXorgGpuMode(gpu: GpuMode): boolean {
  const lower = gpu.toLowerCase();
  return lower === 'xorg' || lower.startsWith('xorg:');
}

/** Validates and normalizes a user-supplied GPU option (defaults to "auto"). */
export function parseGpuMode(value?: string): GpuMode {
  if (value === undefined) return 'auto';
  const trimmed = value.trim();
  if (!trimmed) return 'auto';
  if (/[\s\0]/.test(trimmed)) {
    throw new CalciteError(
      'bad_gpu',
      `Invalid gpu value "${value}": expected "auto", "off", a device path (/dev/dri/renderD128 or /dev/dri/card0), "egl[N]", an index ("0"), a vendor ("nvidia"|"amd"|"intel"), or "xorg[:<target>]"`,
    );
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'auto' || lower === 'off') return lower;
  return trimmed;
}

function defaultReadDir(path: string): string[] | null {
  try {
    return readdirSync(path);
  } catch {
    return null;
  }
}

function defaultReadText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function defaultCanReadWrite(path: string): boolean {
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function compareSemver(version: string, target: readonly [number, number, number]): number | null {
  const parts = version.split('.').map((p) => Number.parseInt(p, 10));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  for (let i = 0; i < target.length; i++) {
    const actual = parts[i] ?? 0;
    const min = target[i];
    if (actual < min) return -1;
    if (actual > min) return 1;
  }
  return 0;
}

/** True when {@code version} is strictly below VirtualGL 3.0.0 (which introduced the EGL backend). */
export function isVirtualGlTooOldForEgl(version: string | null): boolean {
  if (!version) return false;
  return compareSemver(version, MIN_VGL_EGL_VERSION) === -1;
}

/** True when {@code version} is below the recommended VirtualGL 3.1.5 (which fixes Minecraft EGL FBO blit bugs). */
export function isVirtualGlBelowRecommended(version: string | null): boolean {
  if (!version) return false;
  return compareSemver(version, RECOMMENDED_VGL_VERSION) === -1;
}

export function virtualGlVersionWarning(version: string | null): string | undefined {
  if (!version || isVirtualGlTooOldForEgl(version) || !isVirtualGlBelowRecommended(version)) return undefined;
  return `VirtualGL ${version} detected; VirtualGL 3.1.5+ is recommended for Minecraft (fixes EGL default framebuffer glBlitNamedFramebuffer issues).`;
}

/** Best-effort detection of the installed VirtualGL version (e.g. "3.1.5"). */
export function detectVirtualGlVersion(vglrunPath: string): string | null {
  const queries: [string, string[]][] = [
    ['dpkg-query', ['-W', '-f=${Version}', 'virtualgl']],
    ['rpm', ['-q', '--qf', '%{VERSION}', 'VirtualGL']],
    ['pacman', ['-Q', 'virtualgl']],
  ];
  for (const [cmd, args] of queries) {
    try {
      const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000 }).trim();
      const match = /(\d+\.\d+(?:\.\d+)?)/.exec(out);
      if (match) return match[1];
    } catch {
      // package manager absent or package not installed via it
    }
  }
  try {
    const content = readFileSync(vglrunPath, 'utf8');
    const match = /VirtualGL\s+(\d+\.\d+(?:\.\d+)?)/i.exec(content);
    if (match) return match[1];
  } catch {
    // ignore unreadable script
  }
  return null;
}

/**
 * Parses output from VirtualGL's `eglinfo -e`, e.g.:
 *   EGL device ID: egl0, DRI device path: /dev/dri/card0
 *   EGL device ID: egl1, DRI device path: <none>
 */
export function parseVirtualGlEglInfo(output: string): VirtualGlEglDevice[] {
  const devices: VirtualGlEglDevice[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const idMatch = /\b(egl\d+)\b/i.exec(line);
    if (!idMatch) continue;
    const id = idMatch[1].toLowerCase();
    const driMatch = /(\/dev\/dri\/[^\s,;]+)/.exec(line);
    const driPath = driMatch?.[1];
    const software = !driPath || /\b(software|llvmpipe|swrast|none)\b/i.test(line);
    devices.push({ id, ...(driPath ? { driPath } : {}), ...(software ? { software: true } : {}) });
  }
  return devices;
}

/** Runs VirtualGL's own `eglinfo -e` binary (resolving symlinks so /usr/bin/eglinfo from mesa-utils is not shadowed). */
export function queryVirtualGlEglDevices(vglrunPath: string): VirtualGlEglDevice[] | null {
  let resolvedDir = dirname(vglrunPath);
  try {
    resolvedDir = dirname(realpathSync(vglrunPath));
  } catch {
    // keep raw dirname
  }
  const candidates = [join(resolvedDir, 'eglinfo'), '/opt/VirtualGL/bin/eglinfo', join(dirname(vglrunPath), 'eglinfo')];
  const seen = new Set<string>();
  for (const bin of candidates) {
    if (seen.has(bin) || !existsSync(bin)) continue;
    seen.add(bin);
    try {
      const out = execFileSync(bin, ['-e'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
      const parsed = parseVirtualGlEglInfo(out);
      if (parsed.length > 0) return parsed;
    } catch {
      // not VirtualGL's eglinfo (e.g. mesa-utils eglinfo) or EGL failed to initialize
    }
  }
  return null;
}

/** Finds vglrun on PATH or standard VirtualGL installation directories such as /opt/VirtualGL/bin/vglrun. */
export function findVglrun(probe: Pick<GpuSystemProbe, 'which' | 'exists'>): string | null {
  const onPath = probe.which('vglrun');
  if (onPath) return onPath;
  for (const candidate of VGLRUN_FALLBACK_PATHS) {
    if (probe.exists(candidate)) return candidate;
  }
  return null;
}

interface EglVendorIcd {
  source: string;
  libraryPath?: string;
}

/**
 * Enumerates GLVND EGL vendor ICDs honoring __EGL_VENDOR_LIBRARY_FILENAMES, __EGL_VENDOR_LIBRARY_DIRS,
 * and the default system directories.
 */
export function listEglVendorIcds(probe: Pick<GpuSystemProbe, 'env' | 'readdir' | 'readText' | 'exists'>): EglVendorIcd[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const addFile = (filePath: string) => {
    if (!filePath || seen.has(filePath) || !probe.exists(filePath)) return;
    seen.add(filePath);
    files.push(filePath);
  };

  // The probe describes a Linux filesystem even when the host running the tests is Windows.
  const explicitFiles = probe.env.__EGL_VENDOR_LIBRARY_FILENAMES;
  if (explicitFiles) {
    for (const p of explicitFiles.split(posix.delimiter)) addFile(p.trim());
  } else {
    const dirs = probe.env.__EGL_VENDOR_LIBRARY_DIRS
      ? probe.env.__EGL_VENDOR_LIBRARY_DIRS
          .split(posix.delimiter)
          .map((d) => d.trim())
          .filter(Boolean)
      : EGL_VENDOR_DIRS;
    for (const dir of dirs) {
      for (const entry of (probe.readdir(dir) ?? []).sort()) {
        if (entry.endsWith('.json')) addFile(posix.join(dir, entry));
      }
    }
  }

  return files.map((filePath) => {
    const raw = probe.readText(filePath);
    let libraryPath: string | undefined;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { ICD?: { library_path?: unknown } };
        if (typeof parsed.ICD?.library_path === 'string' && parsed.ICD.library_path.trim()) {
          libraryPath = parsed.ICD.library_path.trim();
        }
      } catch {
        // tolerate unreadable/non-JSON test fixtures
      }
    }
    return { source: filePath, ...(libraryPath ? { libraryPath } : {}) };
  });
}

/** Lists installed GLVND EGL vendor ICD names for diagnostics. */
export function listEglVendors(probe: Pick<GpuSystemProbe, 'env' | 'readdir' | 'readText' | 'exists'>): string[] {
  return listEglVendorIcds(probe).map((i) => i.source.split('/').at(-1) ?? i.source);
}

function hasVendorEglDriver(vendor: GpuVendor, icds: EglVendorIcd[], probe: Pick<GpuSystemProbe, 'hasSharedLib' | 'exists'>): boolean {
  const matchesIcd = (pattern: RegExp) =>
    icds.some((i) => {
      if (i.libraryPath && pattern.test(i.libraryPath)) {
        return !i.libraryPath.startsWith('/') || probe.exists(i.libraryPath);
      }
      return pattern.test(i.source);
    });
  if (vendor === 'nvidia') {
    return matchesIcd(/nvidia/i) || probe.hasSharedLib('libEGL_nvidia.so.0');
  }
  if (vendor === 'amd' || vendor === 'intel') {
    return matchesIcd(/mesa/i) || probe.hasSharedLib('libEGL_mesa.so.0');
  }
  return icds.length > 0 || probe.hasSharedLib('libEGL.so.1');
}

function vendorDriverInstallHint(vendor: GpuVendor): string {
  if (vendor === 'nvidia') {
    return 'NVIDIA EGL driver library (libEGL_nvidia.so.0 / 10_nvidia.json) is missing; install the matching NVIDIA GL/EGL packages (e.g. `sudo apt install libegl1 libnvidia-gl-<driver-version>` or full NVIDIA driver).';
  }
  return 'Mesa EGL / DRI driver libraries are missing; install them (Debian/Ubuntu: `sudo apt install libegl1 libegl-mesa0 libgl1-mesa-dri`; Fedora: `sudo dnf install mesa-libEGL mesa-dri-drivers`).';
}

/** Finds Mesa's software Vulkan ICD (Lavapipe) so `--gpu off` can keep Vulkan off hardware GPUs when present. */
export function findLavapipeVulkanIcd(probe: Pick<GpuSystemProbe, 'readdir' | 'exists'>): string | undefined {
  for (const dir of VULKAN_ICD_DIRS) {
    for (const entry of (probe.readdir(dir) ?? []).sort()) {
      if (/^lvp_icd.*\.json$/i.test(entry)) {
        const full = posix.join(dir, entry);
        if (probe.exists(full)) return full;
      }
    }
  }
  return undefined;
}

function parseUevent(text: string | null): { driver?: string; pciSlot?: string } {
  if (!text) return {};
  let driver: string | undefined;
  let pciSlot: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('DRIVER=')) driver = line.slice('DRIVER='.length).trim() || undefined;
    else if (line.startsWith('PCI_SLOT_NAME=')) pciSlot = line.slice('PCI_SLOT_NAME='.length).trim() || undefined;
  }
  return { driver, pciSlot };
}

function isLikelyDiscrete(info: {
  vendor: GpuVendor;
  pciClass?: string;
  vramBytes?: number;
  hasLocalMemory?: boolean;
  driver?: string;
}): boolean {
  if (info.driver && (SOFTWARE_DRIVERS.has(info.driver) || PARAVIRT_DRIVERS.has(info.driver))) return false;
  // PCI class 0x0302xx = 3D controller (datacenter GPUs like T4/L4/A100/H100 and dGPUs without display outputs).
  if (info.pciClass?.toLowerCase().startsWith('0x0302')) return true;
  if (info.vendor === 'nvidia') return true;
  if (info.vendor === 'amd' && info.vramBytes !== undefined && info.vramBytes >= DISCRETE_VRAM_THRESHOLD) return true;
  if (info.vendor === 'intel' && info.hasLocalMemory) return true;
  return false;
}

function devicePriority(d: LinuxGpuDevice): number {
  if (d.software) return 4;
  if (d.driver && PARAVIRT_DRIVERS.has(d.driver)) return 3;
  if (d.metadataUnknown) return 2;
  if (d.discrete) return 0;
  return 1;
}

function findSiblingCardNode(sysDev: string, probe: Pick<GpuSystemProbe, 'readdir' | 'exists'>): { cardName?: string; cardNode?: string } {
  const drmEntries = probe.readdir(`${sysDev}/drm`) ?? [];
  const cardName = drmEntries
    .filter((e) => /^card\d+$/.test(e))
    .sort((a, b) => Number.parseInt(a.slice(4), 10) - Number.parseInt(b.slice(4), 10))
    .at(0);
  if (!cardName) return {};
  const cardNode = `/dev/dri/${cardName}`;
  return { cardName, cardNode: probe.exists(cardNode) ? cardNode : cardNode };
}

/**
 * Discovers DRM render nodes (/dev/dri/renderD*) on Linux, enriched with sysfs vendor, driver, sibling card node,
 * PCI slot and permissions. Sorted with discrete hardware GPUs first, then integrated GPUs, then unknown-metadata /
 * paravirtualized / software nodes, and by node number.
 */
export function discoverLinuxGpus(probe: GpuSystemProbe): LinuxGpuDevice[] {
  if (probe.platform !== 'linux') return [];
  const entries = probe.readdir('/dev/dri') ?? [];
  const devices: LinuxGpuDevice[] = [];
  for (const name of entries) {
    const match = /^renderD(\d+)$/.exec(name);
    if (!match) continue;
    const nodeNumber = Number.parseInt(match[1], 10);
    const renderNode = `/dev/dri/${name}`;
    const sysDev = `/sys/class/drm/${name}/device`;
    const vendorId = probe.readText(`${sysDev}/vendor`)?.trim().toLowerCase() || undefined;
    const deviceId = probe.readText(`${sysDev}/device`)?.trim().toLowerCase() || undefined;
    const pciClass = probe.readText(`${sysDev}/class`)?.trim().toLowerCase() || undefined;
    const { driver, pciSlot } = parseUevent(probe.readText(`${sysDev}/uevent`));
    const vramRaw = probe.readText(`${sysDev}/mem_info_vram_total`)?.trim();
    const vramParsed = vramRaw ? Number.parseInt(vramRaw, 10) : NaN;
    const vramBytes = Number.isFinite(vramParsed) && vramParsed > 0 ? vramParsed : undefined;
    const { cardName, cardNode } = findSiblingCardNode(sysDev, probe);

    // Intel dGPUs expose lmem_total_bytes under the DRM card sysfs directory (PCI_DEVICE/drm/cardN/lmem_total_bytes).
    const hasLocalMemory =
      (cardName !== undefined &&
        (probe.exists(`${sysDev}/drm/${cardName}/lmem_total_bytes`) || probe.exists(`/sys/class/drm/${cardName}/lmem_total_bytes`))) ||
      probe.exists(`${sysDev}/lmem_total_bytes`) ||
      probe.exists(`${sysDev}/local_memory`);

    const vendor: GpuVendor = (vendorId && VENDOR_MAP[vendorId]) || (driver === 'nvidia' ? 'nvidia' : 'other');
    const software = driver !== undefined && SOFTWARE_DRIVERS.has(driver);
    const metadataUnknown = !vendorId && !driver && !pciSlot;
    const discrete = !software && !metadataUnknown && isLikelyDiscrete({ vendor, pciClass, vramBytes, hasLocalMemory, driver });

    devices.push({
      renderNode,
      name,
      ...(cardNode ? { cardNode } : {}),
      nodeNumber,
      accessible: probe.canReadWrite(renderNode),
      vendor,
      vendorId,
      deviceId,
      driver,
      pciSlot,
      pciClass,
      vramBytes,
      discrete,
      software,
      ...(metadataUnknown ? { metadataUnknown: true } : {}),
    });
  }
  devices.sort((a, b) => devicePriority(a) - devicePriority(b) || a.nodeNumber - b.nodeNumber);
  return devices;
}

/**
 * Resolves the exact VirtualGL `-d` / `VGL_DISPLAY` identifier for a physical Linux GPU device.
 * VirtualGL 3.x matches paths against EGL_DRM_DEVICE_FILE_EXT (typically `/dev/dri/cardN`), not `/dev/dri/renderDN`.
 * When `eglinfo -e` output is available, maps directly to the matching `eglN` ID; otherwise uses the sibling card node.
 */
export function resolveVirtualGlDisplayTarget(
  gpu: LinuxGpuDevice,
  eglDevices: VirtualGlEglDevice[] | null,
  hardwareCount: number,
): { target: string } | { error: string } {
  if (eglDevices !== null) {
    const candidates = [gpu.cardNode, gpu.renderNode].filter((p): p is string => Boolean(p));
    for (const candidate of candidates) {
      const hit = eglDevices.find((e) => e.driPath === candidate && !e.software);
      if (hit) return { target: hit.id };
    }
    const hwEgl = eglDevices.filter((e) => !e.software);
    if (hwEgl.length === 1 && hardwareCount === 1) {
      return { target: hwEgl[0].id };
    }
    const listed = eglDevices.map((e) => `${e.id}${e.driPath ? ` (${e.driPath})` : ' (software/no DRI)'}`).join(', ') || 'none';
    return {
      error: `VirtualGL eglinfo did not report a matching EGL device for ${gpu.renderNode}${gpu.cardNode ? ` / ${gpu.cardNode}` : ''} (EGL devices: ${listed}). Ensure GPU EGL drivers are installed and accessible, or specify "--gpu egl0".`,
    };
  }
  if (gpu.cardNode) {
    return { target: gpu.cardNode };
  }
  if (hardwareCount === 1) {
    return { target: 'egl' };
  }
  return {
    error: `Cannot map ${gpu.renderNode} to a VirtualGL EGL device without sysfs card node or VirtualGL's eglinfo. Pass "/dev/dri/card<N>" or "egl<N>" (see \`/opt/VirtualGL/bin/eglinfo -e\`).`,
  };
}

/**
 * Converts a Linux sysfs PCI slot (hexadecimal "0000:0a:00.0") into an Xorg BusID (decimal "PCI:10:0:0", or
 * "PCI:10@1:0:0" when the PCI domain is non-zero).
 */
export function pciSlotToXorgBusId(pciSlot: string): string | null {
  const m = /^([0-9a-fA-F]+):([0-9a-fA-F]+):([0-9a-fA-F]+)\.([0-9a-fA-F]+)$/.exec(pciSlot.trim());
  if (!m) return null;
  const domain = Number.parseInt(m[1], 16);
  const bus = Number.parseInt(m[2], 16);
  const dev = Number.parseInt(m[3], 16);
  const fn = Number.parseInt(m[4], 16);
  const busPart = domain === 0 ? String(bus) : `${bus}@${domain}`;
  return `PCI:${busPart}:${dev}:${fn}`;
}

/** Generates a minimal headless NVIDIA xorg.conf using AllowEmptyInitialConfiguration and UseDisplayDevice "None". */
export function renderNvidiaHeadlessXorgConf(busId: string, width: number, height: number): string {
  return [
    'Section "ServerLayout"',
    '    Identifier     "CalciteHeadless"',
    '    Screen      0  "Screen0" 0 0',
    'EndSection',
    '',
    'Section "Device"',
    '    Identifier     "Device0"',
    '    Driver         "nvidia"',
    '    VendorName     "NVIDIA Corporation"',
    `    BusID          "${busId}"`,
    'EndSection',
    '',
    'Section "Screen"',
    '    Identifier     "Screen0"',
    '    Device         "Device0"',
    '    DefaultDepth   24',
    '    Option         "AllowEmptyInitialConfiguration" "True"',
    '    Option         "UseDisplayDevice" "None"',
    '    SubSection     "Display"',
    '        Depth      24',
    `        Virtual    ${width} ${height}`,
    '    EndSubSection',
    'EndSection',
    '',
  ].join('\n');
}

function formatDeviceList(devices: LinuxGpuDevice[]): string {
  if (!devices.length) return 'none';
  return devices
    .map(
      (d) =>
        `${d.renderNode}${d.cardNode ? `/${d.cardNode.split('/').at(-1)}` : ''} (${d.vendor}${d.driver ? `/${d.driver}` : ''}${d.accessible ? '' : ', no rw access'})`,
    )
    .join(', ');
}

function selectGpuBySpec(spec: string, devices: LinuxGpuDevice[]): LinuxGpuDevice | null {
  const hardware = devices.filter((d) => !d.software);
  const lower = spec.toLowerCase();
  if (/^\d+$/.test(spec)) {
    const idx = Number.parseInt(spec, 10);
    return hardware[idx] ?? null;
  }
  if (lower === 'nvidia' || lower === 'amd' || lower === 'intel') {
    return hardware.find((d) => d.vendor === lower && d.accessible) ?? hardware.find((d) => d.vendor === lower) ?? null;
  }
  if (spec.startsWith('/dev/dri/')) {
    return devices.find((d) => d.renderNode === spec || d.cardNode === spec) ?? null;
  }
  if (/^renderD\d+$/.test(spec)) {
    return devices.find((d) => d.name === spec) ?? null;
  }
  if (/^card\d+$/.test(spec)) {
    return devices.find((d) => d.cardNode === `/dev/dri/${spec}`) ?? null;
  }
  return null;
}

interface VirtualGlEnvCheckOk {
  ok: true;
  vglrunPath: string;
  vglVersion: string | null;
  eglDevices: VirtualGlEglDevice[] | null;
  warning?: string;
}

interface VirtualGlEnvCheckFail {
  ok: false;
  code: string;
  message: string;
}

function checkVirtualGlDeps(
  probe: GpuSystemProbe,
  vendor: GpuVendor | 'any',
  strict: boolean,
): VirtualGlEnvCheckOk | VirtualGlEnvCheckFail {
  const vglrunPath = findVglrun(probe);
  if (!vglrunPath) {
    return {
      ok: false,
      code: 'missing_dependency',
      message: `VirtualGL (vglrun) is not installed (checked PATH and /opt/VirtualGL/bin/vglrun). ${VIRTUALGL_INSTALL_HINT}`,
    };
  }
  const vglVersion = probe.virtualGlVersion(vglrunPath);
  if (isVirtualGlTooOldForEgl(vglVersion)) {
    return {
      ok: false,
      code: 'missing_dependency',
      message: `VirtualGL ${vglVersion} does not support the EGL backend (requires VirtualGL 3.0+, 3.1.5+ recommended). ${VIRTUALGL_INSTALL_HINT}`,
    };
  }

  // Ask VirtualGL's own eglinfo first: if it enumerates hardware EGL devices, dynamic libEGL & ICD loading already works
  // (even when libEGL or ICD manifests live in custom GLVND / LD_LIBRARY_PATH locations).
  const eglDevices = probe.virtualGlEglDevices(vglrunPath);
  const eglInfoFoundHardware = Boolean(eglDevices?.some((d) => !d.software));

  if (!eglInfoFoundHardware) {
    if (!probe.hasSharedLib('libEGL.so.1')) {
      return {
        ok: false,
        code: 'missing_dependency',
        message:
          'libEGL.so.1 is missing; VirtualGL EGL backend requires EGL libraries (`sudo apt install libegl1 libegl-mesa0` for AMD/Intel, or NVIDIA GL/EGL packages for NVIDIA).',
      };
    }
    const icds = listEglVendorIcds(probe);
    if (vendor !== 'any' && vendor !== 'other' && !hasVendorEglDriver(vendor, icds, probe)) {
      return {
        ok: false,
        code: strict ? 'missing_dependency' : 'gpu_unavailable',
        message: vendorDriverInstallHint(vendor),
      };
    }
  }

  const warning = virtualGlVersionWarning(vglVersion);
  return { ok: true, vglrunPath, vglVersion, eglDevices, warning };
}

function resolveXorgSpec(spec: string, devices: LinuxGpuDevice[], probe: GpuSystemProbe): GpuPlan {
  const rest = spec.length > 4 ? spec.slice(5) : ''; // strip "xorg" or "xorg:"
  // Reuse an already-running headless Xorg display: e.g. "xorg::1" or "xorg::10.0"
  if (rest.startsWith(':')) {
    const match = /^:(\d+)(?:\.\d+)?$/.exec(rest);
    if (!match) {
      throw new CalciteError('bad_gpu', `Invalid Xorg display in "${spec}" (expected e.g. "xorg::1")`);
    }
    const socket = `/tmp/.X11-unix/X${match[1]}`;
    if (!probe.exists(socket)) {
      throw new CalciteError(
        'gpu_unavailable',
        `Headless Xorg display ${rest} is not running (${socket} not found). Start Xorg first or use the VirtualGL EGL backend ("--gpu auto").`,
      );
    }
    return { requested: spec, backend: 'xorg', device: rest, xorgExistingDisplay: rest };
  }

  const xorgPath = probe.which('Xorg');
  if (!xorgPath) {
    throw new CalciteError(
      'missing_dependency',
      'Headless Xorg fallback requires the Xorg server (`sudo apt install xserver-xorg-core`), or use the universal VirtualGL EGL backend ("--gpu auto").',
    );
  }
  const nvidiaDevices = devices.filter((d) => d.vendor === 'nvidia' && !d.software);
  const target = rest ? selectGpuBySpec(rest, nvidiaDevices) : (nvidiaDevices.find((d) => d.accessible) ?? nvidiaDevices.at(0) ?? null);
  if (!target) {
    throw new CalciteError(
      'gpu_unavailable',
      `Headless Xorg fallback requires an NVIDIA GPU${rest ? ` matching "${rest}"` : ''}; detected devices: ${formatDeviceList(devices)}. For AMD/Intel GPUs use VirtualGL EGL ("--gpu auto" or "--gpu /dev/dri/renderD128").`,
    );
  }
  const busId = target.pciSlot ? pciSlotToXorgBusId(target.pciSlot) : null;
  if (!busId) {
    throw new CalciteError(
      'gpu_unavailable',
      `Could not determine PCI BusID for ${target.renderNode} from /sys/class/drm/${target.name}/device/uevent; pass an existing display via "--gpu xorg::<display>" or use VirtualGL EGL ("--gpu ${target.renderNode}").`,
    );
  }
  return {
    requested: spec,
    backend: 'xorg',
    device: target.renderNode,
    gpu: target,
    xorgPath,
    xorgBusId: busId,
  };
}

/**
 * Resolves the GPU rendering backend and validates dependencies/permissions.
 * - "off": software rendering (Mesa llvmpipe, plus Lavapipe / Vulkan isolation).
 * - "auto": probes for a hardware GPU + VirtualGL EGL, falling back to software rendering with a detailed reason.
 * - Explicit device: validates everything and throws {@link CalciteError} on missing dependencies or inaccessible devices.
 */
export function resolveGpuPlan(opts: {
  gpu?: GpuMode;
  useVirtualDisplay: boolean;
  existingDisplay?: string;
  probe: GpuSystemProbe;
}): GpuPlan {
  const requested = parseGpuMode(opts.gpu);
  const { probe } = opts;

  if (probe.platform !== 'linux') {
    const warning =
      requested !== 'auto' && requested !== 'off'
        ? `Option --gpu="${requested}" is only used on Linux; using the native ${probe.platform} display.`
        : undefined;
    return { requested, backend: 'native', warning };
  }

  const lavapipeIcd = findLavapipeVulkanIcd(probe);

  if (requested === 'off') {
    return { requested, backend: 'software', ...(lavapipeIcd ? { lavapipeIcd } : {}) };
  }

  const devices = discoverLinuxGpus(probe);

  // Explicit headless Xorg fallback: "xorg", "xorg:0", "xorg:/dev/dri/renderD128", "xorg::1"
  if (isXorgGpuMode(requested)) {
    return resolveXorgSpec(requested, devices, probe);
  }

  const hardware = devices.filter((d) => !d.software);

  if (requested === 'auto') {
    if (!opts.useVirtualDisplay && opts.existingDisplay) {
      const hasHardware = hardware.some((d) => d.accessible);
      return hasHardware
        ? { requested, backend: 'native', device: opts.existingDisplay }
        : {
            requested,
            backend: 'software',
            device: opts.existingDisplay,
            ...(lavapipeIcd ? { lavapipeIcd } : {}),
            fallbackReason:
              'No accessible hardware GPU found under /dev/dri for the current DISPLAY; using Mesa llvmpipe software rendering.',
          };
    }

    if (!hardware.length) {
      return {
        requested,
        backend: 'software',
        ...(lavapipeIcd ? { lavapipeIcd } : {}),
        fallbackReason: 'No hardware GPU render node found under /dev/dri; falling back to Mesa llvmpipe software rendering.',
      };
    }
    const accessible = hardware.filter((d) => d.accessible);
    if (!accessible.length) {
      return {
        requested,
        backend: 'software',
        ...(lavapipeIcd ? { lavapipeIcd } : {}),
        fallbackReason: `GPU render node(s) detected (${formatDeviceList(hardware)}), but the current user lacks read/write permissions. ${RENDER_PERM_HINT} Falling back to Mesa llvmpipe software rendering.`,
      };
    }

    let firstFailure: { device: LinuxGpuDevice; message: string } | undefined;
    for (const candidate of accessible) {
      const depCheck = checkVirtualGlDeps(probe, candidate.vendor, false);
      if (!depCheck.ok) {
        firstFailure ??= { device: candidate, message: depCheck.message };
        continue;
      }
      const mapped = resolveVirtualGlDisplayTarget(candidate, depCheck.eglDevices, hardware.length);
      if ('error' in mapped) {
        firstFailure ??= { device: candidate, message: mapped.error };
        continue;
      }
      return {
        requested,
        backend: 'virtualgl',
        device: candidate.renderNode,
        vglDisplay: mapped.target,
        gpu: candidate,
        vglrunPath: depCheck.vglrunPath,
        vglVersion: depCheck.vglVersion ?? undefined,
        warning: depCheck.warning,
      };
    }
    const failed = firstFailure ? firstFailure.device : accessible[0];
    const reason = firstFailure ? firstFailure.message : 'VirtualGL EGL dependencies are missing.';
    return {
      requested,
      backend: 'software',
      ...(lavapipeIcd ? { lavapipeIcd } : {}),
      fallbackReason: `Hardware GPU ${failed.renderNode} (${failed.vendor}${failed.driver ? `/${failed.driver}` : ''}) detected, but ${reason} Falling back to Mesa llvmpipe software rendering.`,
    };
  }

  // Explicit VirtualGL EGL device target: "egl", "egl0", "egl1", ...
  if (/^egl\d*$/i.test(requested)) {
    const target = requested.toLowerCase();
    const depCheck = checkVirtualGlDeps(probe, 'any', true);
    if (!depCheck.ok) {
      throw new CalciteError(depCheck.code, depCheck.message);
    }
    if (depCheck.eglDevices !== null) {
      if (target === 'egl') {
        const hw = depCheck.eglDevices.find((d) => !d.software);
        if (!hw) {
          throw new CalciteError(
            'gpu_unavailable',
            `VirtualGL eglinfo found no hardware EGL device for "${requested}". Check GPU EGL drivers and /dev/dri permissions, or use "--gpu off".`,
          );
        }
        return {
          requested,
          backend: 'virtualgl',
          device: hw.driPath ?? hw.id,
          vglDisplay: hw.id,
          vglrunPath: depCheck.vglrunPath,
          vglVersion: depCheck.vglVersion ?? undefined,
          warning: depCheck.warning,
        };
      }
      const matchedEgl = depCheck.eglDevices.find((d) => d.id === target);
      if (!matchedEgl) {
        const listed = depCheck.eglDevices.map((d) => `${d.id}${d.driPath ? ` (${d.driPath})` : ''}`).join(', ') || 'none';
        throw new CalciteError('gpu_unavailable', `VirtualGL EGL device "${target}" was not found (available: ${listed}).`);
      }
      if (matchedEgl.software) {
        throw new CalciteError(
          'gpu_unavailable',
          `VirtualGL EGL device "${target}" is a software rasterizer (no hardware DRI device). Pick a hardware EGL device or pass "--gpu off".`,
        );
      }
    }
    return {
      requested,
      backend: 'virtualgl',
      device: target,
      vglDisplay: target,
      vglrunPath: depCheck.vglrunPath,
      vglVersion: depCheck.vglVersion ?? undefined,
      warning: depCheck.warning,
    };
  }

  // Explicit DRI path (/dev/dri/renderD* or /dev/dri/card*), node name, index ("0", "1"), or vendor ("nvidia", "amd", "intel")
  const matched = selectGpuBySpec(requested, devices);
  if (!matched) {
    if (requested.startsWith('/dev/dri/')) {
      if (!probe.exists(requested)) {
        throw new CalciteError(
          'gpu_unavailable',
          `GPU device "${requested}" does not exist. Detected render nodes: ${formatDeviceList(devices)}.`,
        );
      }
      if (!probe.canReadWrite(requested)) {
        throw new CalciteError('gpu_unavailable', `Current user cannot read/write GPU device "${requested}". ${RENDER_PERM_HINT}`);
      }
      const depCheck = checkVirtualGlDeps(probe, 'any', true);
      if (!depCheck.ok) throw new CalciteError(depCheck.code, depCheck.message);
      // Direct /dev/dri/cardN path can be passed straight to VirtualGL (or mapped via eglinfo when available).
      const eglMatch = depCheck.eglDevices?.find((e) => e.driPath === requested && !e.software);
      if (/^\/dev\/dri\/renderD\d+$/.test(requested) && !eglMatch) {
        throw new CalciteError(
          'gpu_unavailable',
          `Cannot map "${requested}" to a VirtualGL EGL card device. Pass "/dev/dri/card<N>" or "egl<N>" (run \`/opt/VirtualGL/bin/eglinfo -e\`).`,
        );
      }
      return {
        requested,
        backend: 'virtualgl',
        device: requested,
        vglDisplay: eglMatch?.id ?? requested,
        vglrunPath: depCheck.vglrunPath,
        vglVersion: depCheck.vglVersion ?? undefined,
        warning: depCheck.warning,
      };
    }
    throw new CalciteError(
      'gpu_unavailable',
      `No GPU matches "${requested}". Detected render nodes: ${formatDeviceList(devices)}. Valid values: "auto", "off", "/dev/dri/renderD<N>", "/dev/dri/card<N>", "egl[N]", index ("0"), vendor ("nvidia"|"amd"|"intel"), or "xorg[:<target>]".`,
    );
  }

  if (!matched.accessible) {
    throw new CalciteError(
      'gpu_unavailable',
      `GPU device ${matched.renderNode} is not readable/writable by the current user. ${RENDER_PERM_HINT}`,
    );
  }
  const depCheck = checkVirtualGlDeps(probe, matched.vendor, true);
  if (!depCheck.ok) {
    throw new CalciteError(depCheck.code, depCheck.message);
  }
  const mapped = resolveVirtualGlDisplayTarget(matched, depCheck.eglDevices, Math.max(1, hardware.length));
  if ('error' in mapped) {
    throw new CalciteError('gpu_unavailable', mapped.error);
  }
  return {
    requested,
    backend: 'virtualgl',
    device: matched.renderNode,
    vglDisplay: mapped.target,
    gpu: matched,
    vglrunPath: depCheck.vglrunPath,
    vglVersion: depCheck.vglVersion ?? undefined,
    warning: depCheck.warning,
  };
}

/** Creates the live Linux system probe wired to the real filesystem and PATH/library checks. */
export function createSystemGpuProbe(helpers: {
  which: (binary: string) => string | null;
  hasSharedLib: (name: string) => boolean;
}): GpuSystemProbe {
  return {
    platform: process.platform,
    env: process.env,
    readdir: defaultReadDir,
    readText: defaultReadText,
    exists: existsSync,
    canReadWrite: defaultCanReadWrite,
    which: helpers.which,
    hasSharedLib: helpers.hasSharedLib,
    virtualGlVersion: detectVirtualGlVersion,
    virtualGlEglDevices: queryVirtualGlEglDevices,
  };
}

/** Collects a full diagnostic snapshot for `calcite doctor` on Linux. */
export function inspectLinuxGpuEnvironment(probe: GpuSystemProbe): LinuxGpuDiagnostics {
  const devices = discoverLinuxGpus(probe);
  const vglrun = findVglrun(probe);
  const vglVersion = vglrun ? probe.virtualGlVersion(vglrun) : null;
  const vglVersionWarning = virtualGlVersionWarning(vglVersion);
  const vglEglDevices = vglrun && !isVirtualGlTooOldForEgl(vglVersion) ? probe.virtualGlEglDevices(vglrun) : null;
  const hasLibEgl = probe.hasSharedLib('libEGL.so.1');
  const eglVendors = listEglVendors(probe);
  const xorg = probe.which('Xorg');
  const autoPlan = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe });
  return { devices, vglrun, vglVersion, vglVersionWarning, vglEglDevices, hasLibEgl, eglVendors, xorg, autoPlan };
}
