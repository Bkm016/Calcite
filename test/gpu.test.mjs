import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SharedDisplayPool, applyDisplayEnv, buildDisplayWiring, isProcAlive } from '../dist/display.js';
import {
  discoverLinuxGpus,
  inspectLinuxGpuEnvironment,
  isSoftwareRendererName,
  isVirtualGlBelowRecommended,
  isVirtualGlTooOldForEgl,
  parseGpuMode,
  parseVirtualGlEglInfo,
  pciSlotToXorgBusId,
  renderNvidiaHeadlessXorgConf,
  resolveGpuPlan,
} from '../dist/gpu.js';
import { CalciteError } from '../dist/types.js';

/** Builds a synthetic Linux system probe from declarative files, binaries, libraries and permissions. */
function fakeProbe(spec = {}) {
  const dirs = new Map(Object.entries(spec.dirs ?? {}));
  const files = new Map(Object.entries(spec.files ?? {}));
  const existsSet = new Set([...files.keys(), ...(spec.exists ?? [])]);
  const rwSet = new Set(spec.rw ?? []);
  const bins = new Map(Object.entries(spec.bins ?? {}));
  const libs = new Set(spec.libs ?? []);
  return {
    platform: spec.platform ?? 'linux',
    env: spec.env ?? {},
    readdir: (p) => dirs.get(p) ?? null,
    readText: (p) => files.get(p) ?? null,
    exists: (p) => existsSet.has(p),
    canReadWrite: (p) => rwSet.has(p),
    which: (name) => bins.get(name) ?? null,
    hasSharedLib: (name) => libs.has(name),
    virtualGlVersion: () => spec.vglVersion ?? '3.1.5',
    virtualGlEglDevices: () => (spec.vglEglDevices === undefined ? null : spec.vglEglDevices),
  };
}

/**
 * Multi-GPU workstation fixture mirroring real non-sequential DRM card/render numbering:
 * - renderD128 -> card2 (AMD integrated)
 * - renderD129 -> card1 (NVIDIA discrete)
 * - renderD130 -> vgem (software node)
 */
function multiGpuProbe(overrides = {}) {
  return fakeProbe({
    dirs: {
      '/dev/dri': ['card1', 'card2', 'renderD128', 'renderD129', 'renderD130'],
      '/sys/class/drm/renderD128/device/drm': ['card2', 'renderD128'],
      '/sys/class/drm/renderD129/device/drm': ['card1', 'renderD129'],
      '/usr/share/glvnd/egl_vendor.d': ['10_nvidia.json', '50_mesa.json'],
      ...(overrides.dirs ?? {}),
    },
    files: {
      '/sys/class/drm/renderD128/device/vendor': '0x1002\n',
      '/sys/class/drm/renderD128/device/device': '0x13c0\n',
      '/sys/class/drm/renderD128/device/class': '0x030000\n',
      '/sys/class/drm/renderD128/device/mem_info_vram_total': String(512 * 1024 * 1024),
      '/sys/class/drm/renderD128/device/uevent': 'DRIVER=amdgpu\nPCI_SLOT_NAME=0000:12:00.0\n',
      '/sys/class/drm/renderD129/device/vendor': '0x10de\n',
      '/sys/class/drm/renderD129/device/device': '0x2b85\n',
      '/sys/class/drm/renderD129/device/class': '0x030000\n',
      '/sys/class/drm/renderD129/device/uevent': 'DRIVER=nvidia\nPCI_SLOT_NAME=0000:0a:00.0\n',
      '/sys/class/drm/renderD130/device/uevent': 'DRIVER=vgem\n',
      '/usr/share/glvnd/egl_vendor.d/10_nvidia.json': '{"ICD":{"library_path":"libEGL_nvidia.so.0"}}',
      '/usr/share/glvnd/egl_vendor.d/50_mesa.json': '{"ICD":{"library_path":"libEGL_mesa.so.0"}}',
      ...(overrides.files ?? {}),
    },
    exists: ['/opt/VirtualGL/bin/vglrun', '/dev/dri/card1', '/dev/dri/card2', ...(overrides.exists ?? [])],
    rw: overrides.rw ?? ['/dev/dri/renderD128', '/dev/dri/renderD129', '/dev/dri/renderD130'],
    bins: overrides.bins ?? { Xvfb: '/usr/bin/Xvfb', Xorg: '/usr/bin/Xorg' },
    libs: overrides.libs ?? ['libEGL.so.1', 'libEGL_nvidia.so.0', 'libEGL_mesa.so.0'],
    env: overrides.env ?? {},
    vglVersion: overrides.vglVersion ?? '3.1.5',
    vglEglDevices:
      overrides.vglEglDevices === undefined
        ? [
            { id: 'egl0', driPath: '/dev/dri/card1' },
            { id: 'egl1', driPath: '/dev/dri/card2' },
            { id: 'egl2', software: true },
          ]
        : overrides.vglEglDevices,
    platform: overrides.platform ?? 'linux',
  });
}

test('parseGpuMode normalizes defaults and rejects invalid whitespace', () => {
  assert.equal(parseGpuMode(undefined), 'auto');
  assert.equal(parseGpuMode(''), 'auto');
  assert.equal(parseGpuMode(' AUTO '), 'auto');
  assert.equal(parseGpuMode('Off'), 'off');
  assert.equal(parseGpuMode('/dev/dri/renderD128'), '/dev/dri/renderD128');
  assert.equal(parseGpuMode('/dev/dri/card0'), '/dev/dri/card0');
  assert.equal(parseGpuMode('xorg::1'), 'xorg::1');
  assert.throws(
    () => parseGpuMode('nvidia foo'),
    (err) => err instanceof CalciteError && err.code === 'bad_gpu',
  );
});

test('parseVirtualGlEglInfo extracts egl device IDs, DRI paths and software entries', () => {
  const parsed = parseVirtualGlEglInfo(`
    EGL device ID: egl0, DRI device path: /dev/dri/card1
    EGL device ID: egl1, DRI device path: /dev/dri/card2
    EGL device ID: egl2, DRI device path: <none>
  `);
  assert.deepEqual(parsed, [
    { id: 'egl0', driPath: '/dev/dri/card1' },
    { id: 'egl1', driPath: '/dev/dri/card2' },
    { id: 'egl2', software: true },
  ]);
});

test('discoverLinuxGpus prefers discrete GPUs (including Intel card lmem) and does not mark unknown sysfs as software', () => {
  const devices = discoverLinuxGpus(multiGpuProbe());
  assert.deepEqual(
    devices.map((d) => ({ node: d.renderNode, card: d.cardNode, vendor: d.vendor, discrete: d.discrete, software: d.software })),
    [
      { node: '/dev/dri/renderD129', card: '/dev/dri/card1', vendor: 'nvidia', discrete: true, software: false },
      { node: '/dev/dri/renderD128', card: '/dev/dri/card2', vendor: 'amd', discrete: false, software: false },
      { node: '/dev/dri/renderD130', card: undefined, vendor: 'other', discrete: false, software: true },
    ],
  );
  assert.equal(devices[0].pciSlot, '0000:0a:00.0');

  // Dual Intel: integrated renderD128 vs discrete Arc renderD129 with card1/lmem_total_bytes
  const dualIntel = discoverLinuxGpus(
    fakeProbe({
      dirs: {
        '/dev/dri': ['card0', 'card1', 'renderD128', 'renderD129'],
        '/sys/class/drm/renderD128/device/drm': ['card0', 'renderD128'],
        '/sys/class/drm/renderD129/device/drm': ['card1', 'renderD129'],
      },
      files: {
        '/sys/class/drm/renderD128/device/vendor': '0x8086\n',
        '/sys/class/drm/renderD128/device/class': '0x030000\n',
        '/sys/class/drm/renderD128/device/uevent': 'DRIVER=i915\n',
        '/sys/class/drm/renderD129/device/vendor': '0x8086\n',
        '/sys/class/drm/renderD129/device/class': '0x030000\n',
        '/sys/class/drm/renderD129/device/uevent': 'DRIVER=xe\n',
      },
      exists: ['/dev/dri/card0', '/dev/dri/card1', '/sys/class/drm/renderD129/device/drm/card1/lmem_total_bytes'],
      rw: ['/dev/dri/renderD128', '/dev/dri/renderD129'],
    }),
  );
  assert.equal(dualIntel[0].renderNode, '/dev/dri/renderD129');
  assert.equal(dualIntel[0].discrete, true);
  assert.equal(dualIntel[1].renderNode, '/dev/dri/renderD128');
  assert.equal(dualIntel[1].discrete, false);

  // Restricted container: /dev/dri/renderD128 accessible, sysfs metadata completely absent -> NOT software
  const restricted = fakeProbe({
    dirs: { '/dev/dri': ['renderD128'] },
    rw: ['/dev/dri/renderD128'],
    bins: { vglrun: '/usr/bin/vglrun' },
    libs: ['libEGL.so.1'],
    vglEglDevices: [{ id: 'egl0', driPath: '/dev/dri/card0' }],
  });
  const restrictedDevs = discoverLinuxGpus(restricted);
  assert.equal(restrictedDevs.length, 1);
  assert.equal(restrictedDevs[0].software, false);
  assert.equal(restrictedDevs[0].metadataUnknown, true);
  const restrictedPlan = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: restricted });
  assert.equal(restrictedPlan.backend, 'virtualgl');
  assert.equal(restrictedPlan.vglDisplay, 'egl0');
});

test('resolveGpuPlan maps render nodes to VirtualGL eglN or cardN (never raw renderD*)', () => {
  // Multi-GPU workstation with eglinfo -e: renderD129 -> card1 -> egl0
  const autoMulti = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: multiGpuProbe() });
  assert.equal(autoMulti.backend, 'virtualgl');
  assert.equal(autoMulti.device, '/dev/dri/renderD129');
  assert.equal(autoMulti.vglDisplay, 'egl0');
  assert.equal(autoMulti.vglrunPath, '/opt/VirtualGL/bin/vglrun');

  // Without eglinfo -e, falls back to sibling /dev/dri/cardN (not renderD*)
  const noEglInfo = resolveGpuPlan({
    gpu: '/dev/dri/renderD128',
    useVirtualDisplay: true,
    probe: multiGpuProbe({ vglEglDevices: null }),
  });
  assert.equal(noEglInfo.backend, 'virtualgl');
  assert.equal(noEglInfo.device, '/dev/dri/renderD128');
  assert.equal(noEglInfo.vglDisplay, '/dev/dri/card2');

  // Direct /dev/dri/card2 selection works too
  const byCard = resolveGpuPlan({ gpu: '/dev/dri/card2', useVirtualDisplay: true, probe: multiGpuProbe() });
  assert.equal(byCard.backend, 'virtualgl');
  assert.equal(byCard.device, '/dev/dri/renderD128');
  assert.equal(byCard.vglDisplay, 'egl1');

  // Custom GLVND ICD via __EGL_VENDOR_LIBRARY_FILENAMES works even when default dirs lack it
  const customIcdProbe = fakeProbe({
    dirs: {
      '/dev/dri': ['card0', 'renderD128'],
      '/sys/class/drm/renderD128/device/drm': ['card0', 'renderD128'],
    },
    files: {
      '/sys/class/drm/renderD128/device/vendor': '0x10de\n',
      '/sys/class/drm/renderD128/device/uevent': 'DRIVER=nvidia\n',
      '/opt/nvidia/icd.json': '{"ICD":{"library_path":"/opt/nvidia/lib/libEGL_nvidia.so.0"}}',
    },
    exists: ['/dev/dri/card0', '/opt/nvidia/lib/libEGL_nvidia.so.0', '/opt/VirtualGL/bin/vglrun'],
    rw: ['/dev/dri/renderD128'],
    libs: ['libEGL.so.1'],
    env: { __EGL_VENDOR_LIBRARY_FILENAMES: '/opt/nvidia/icd.json' },
  });
  const customPlan = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: customIcdProbe });
  assert.equal(customPlan.backend, 'virtualgl');
  assert.equal(customPlan.vglDisplay, '/dev/dri/card0');
});

test('resolveGpuPlan rejects VirtualGL < 3.0 and software-only eglN devices', () => {
  assert.equal(isVirtualGlTooOldForEgl('2.6.5'), true);
  assert.equal(isVirtualGlTooOldForEgl('3.0.0'), false);
  assert.equal(isVirtualGlBelowRecommended('3.1.4'), true);
  assert.equal(isVirtualGlBelowRecommended('3.1.5'), false);

  // VirtualGL 2.6.5: auto falls back cleanly, explicit throws missing_dependency
  const oldVgl2 = multiGpuProbe({ vglVersion: '2.6.5' });
  const autoOld2 = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: oldVgl2 });
  assert.equal(autoOld2.backend, 'software');
  assert.match(autoOld2.fallbackReason ?? '', /does not support the EGL backend/);
  assert.throws(
    () => resolveGpuPlan({ gpu: 'nvidia', useVirtualDisplay: true, probe: oldVgl2 }),
    (err) => err instanceof CalciteError && err.code === 'missing_dependency',
  );

  // Explicit egl2 (software rasterizer in eglinfo) is rejected immediately
  assert.throws(
    () => resolveGpuPlan({ gpu: 'egl2', useVirtualDisplay: true, probe: multiGpuProbe() }),
    (err) => err instanceof CalciteError && err.code === 'gpu_unavailable' && /software rasterizer/i.test(err.message),
  );
});

test('resolveGpuPlan falls back cleanly with actionable hints in auto mode', () => {
  const noGpu = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: fakeProbe() });
  assert.equal(noGpu.backend, 'software');
  assert.match(noGpu.fallbackReason ?? '', /No hardware GPU render node/);

  const noVgl = resolveGpuPlan({
    gpu: 'auto',
    useVirtualDisplay: true,
    probe: fakeProbe({
      dirs: {
        '/dev/dri': ['renderD128'],
        '/sys/class/drm/renderD128/device/drm': ['card0', 'renderD128'],
        '/usr/share/glvnd/egl_vendor.d': ['50_mesa.json'],
      },
      files: {
        '/sys/class/drm/renderD128/device/vendor': '0x1002\n',
        '/sys/class/drm/renderD128/device/uevent': 'DRIVER=amdgpu\n',
        '/usr/share/glvnd/egl_vendor.d/50_mesa.json': '{"ICD":{"library_path":"libEGL_mesa.so.0"}}',
      },
      rw: ['/dev/dri/renderD128'],
      libs: ['libEGL.so.1', 'libEGL_mesa.so.0'],
    }),
  });
  assert.equal(noVgl.backend, 'software');
  assert.match(noVgl.fallbackReason ?? '', /VirtualGL \(vglrun\) is not installed/);
  assert.match(noVgl.fallbackReason ?? '', /vglserver_config/);

  const noPerm = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: multiGpuProbe({ rw: [] }) });
  assert.equal(noPerm.backend, 'software');
  assert.match(noPerm.fallbackReason ?? '', /usermod -aG render,video/);

  const forcedOff = resolveGpuPlan({ gpu: 'off', useVirtualDisplay: true, probe: multiGpuProbe() });
  assert.equal(forcedOff.backend, 'software');
  assert.equal(forcedOff.fallbackReason, undefined);
});

test('resolveGpuPlan handles headless NVIDIA Xorg fallback and PCI BusID conversion', () => {
  assert.equal(pciSlotToXorgBusId('0000:0a:00.0'), 'PCI:10:0:0');
  assert.equal(pciSlotToXorgBusId('0001:2b:03.1'), 'PCI:43@1:3:1');
  assert.equal(pciSlotToXorgBusId('bad'), null);

  const conf = renderNvidiaHeadlessXorgConf('PCI:10:0:0', 1920, 1080);
  assert.match(conf, /Driver\s+"nvidia"/);
  assert.match(conf, /BusID\s+"PCI:10:0:0"/);
  assert.match(conf, /AllowEmptyInitialConfiguration/);
  assert.match(conf, /UseDisplayDevice.*None/);

  const xorgPlan = resolveGpuPlan({ gpu: 'xorg', useVirtualDisplay: true, probe: multiGpuProbe() });
  assert.equal(xorgPlan.backend, 'xorg');
  assert.equal(xorgPlan.xorgBusId, 'PCI:10:0:0');

  const existingXorg = resolveGpuPlan({
    gpu: 'xorg::10',
    useVirtualDisplay: true,
    probe: multiGpuProbe({ exists: ['/tmp/.X11-unix/X10'] }),
  });
  assert.equal(existingXorg.backend, 'xorg');
  assert.equal(existingXorg.xorgExistingDisplay, ':10');
});

test('buildDisplayWiring and applyDisplayEnv isolate GPU, software GL and Vulkan ICDs cleanly', () => {
  const gpuPlan = resolveGpuPlan({ gpu: 'auto', useVirtualDisplay: true, probe: multiGpuProbe() });
  const gpuWiring = buildDisplayWiring({ plan: gpuPlan, display: ':99', virtual: true, hasLibEgl: true });
  assert.deepEqual(gpuWiring.commandPrefix, ['/opt/VirtualGL/bin/vglrun', '-d', 'egl0']);
  assert.equal(gpuWiring.env.DISPLAY, ':99');
  assert.equal(gpuWiring.env.VGL_DISPLAY, 'egl0');
  assert.equal(gpuWiring.env.VGL_LOGO, '0');
  assert.equal(gpuWiring.env.VK_DRIVER_FILES, '/dev/null');

  const mergedGpuEnv = applyDisplayEnv(
    {
      PATH: '/usr/bin',
      LIBGL_ALWAYS_SOFTWARE: '1',
      GALLIUM_DRIVER: 'llvmpipe',
      SDL_VIDEO_FORCE_EGL: '1',
    },
    { ...gpuWiring, release: () => undefined },
  );
  assert.equal(mergedGpuEnv.LIBGL_ALWAYS_SOFTWARE, undefined);
  assert.equal(mergedGpuEnv.GALLIUM_DRIVER, undefined);
  assert.equal(mergedGpuEnv.SDL_VIDEO_FORCE_EGL, undefined);
  assert.equal(mergedGpuEnv.VGL_DISPLAY, 'egl0');

  // Software mode picks Lavapipe ICD when present (or /dev/null) so Vulkan cannot bypass `--gpu off`
  const swProbe = multiGpuProbe({
    dirs: { '/usr/share/vulkan/icd.d': ['nvidia_icd.json', 'lvp_icd.x86_64.json'] },
    exists: ['/usr/share/vulkan/icd.d/lvp_icd.x86_64.json'],
  });
  const swPlan = resolveGpuPlan({ gpu: 'off', useVirtualDisplay: true, probe: swProbe });
  const swWiring = buildDisplayWiring({ plan: swPlan, display: ':99', virtual: true, hasLibEgl: true });
  assert.equal(swWiring.commandPrefix, undefined);
  assert.equal(swWiring.env.VK_DRIVER_FILES, '/usr/share/vulkan/icd.d/lvp_icd.x86_64.json');
  assert.equal(swWiring.env.LIBGL_ALWAYS_SOFTWARE, '1');
  assert.equal(swWiring.env.GALLIUM_DRIVER, 'llvmpipe');
  assert.equal(swWiring.env.SDL_VIDEO_FORCE_EGL, '1');
});

test('SharedDisplayPool coalesces concurrent startups and recovers from signal-killed processes', async () => {
  const pool = new SharedDisplayPool();
  let starts = 0;
  let kills = 0;
  let alive = true;

  const start = async () => {
    starts++;
    await new Promise((r) => setTimeout(r, 20));
    return {
      display: `:${98 + starts}`,
      isAlive: () => alive,
      kill: () => {
        kills++;
        alive = false;
      },
    };
  };

  // Concurrent acquires share a single startup and do not leak
  const [l1, l2] = await Promise.all([pool.acquire('xvfb', start), pool.acquire('xvfb', start)]);
  assert.equal(starts, 1);
  assert.equal(l1.display, ':99');
  assert.equal(l2.display, ':99');
  l1.release();
  assert.equal(kills, 0);

  // Simulate SIGKILL while l2 is still held -> next acquire starts a fresh server instead of reusing dead one
  alive = false;
  let alive2 = true;
  const l3 = await pool.acquire('xvfb', async () => {
    starts++;
    return {
      display: ':100',
      isAlive: () => alive2,
      kill: () => {
        kills++;
        alive2 = false;
      },
    };
  });
  assert.equal(starts, 2);
  assert.equal(l3.display, ':100');

  // Releasing old l2 cleans up its own entry without affecting the new server
  l2.release();
  assert.equal(kills, 1);
  assert.equal(alive2, true);
  l3.release();
  assert.equal(kills, 2);

  // isProcAlive checks both exitCode and signalCode
  assert.equal(isProcAlive({ exitCode: null, signalCode: null }), true);
  assert.equal(isProcAlive({ exitCode: 0, signalCode: null }), false);
  assert.equal(isProcAlive({ exitCode: null, signalCode: 'SIGKILL' }), false);
});

test('software renderer detection and doctor diagnostics snapshot', () => {
  assert.equal(isSoftwareRendererName('llvmpipe (LLVM 19.1.1, 256 bits)'), true);
  assert.equal(isSoftwareRendererName('NVIDIA GeForce RTX 5090 D/PCIe/SSE2'), false);
  assert.equal(isSoftwareRendererName('AMD Radeon RX 7900 XTX (radeonsi, navi31)'), false);

  const diag = inspectLinuxGpuEnvironment(multiGpuProbe());
  assert.equal(diag.devices.length, 3);
  assert.equal(diag.vglrun, '/opt/VirtualGL/bin/vglrun');
  assert.equal(diag.autoPlan.backend, 'virtualgl');
  assert.equal(diag.autoPlan.device, '/dev/dri/renderD129');
  assert.equal(diag.autoPlan.vglDisplay, 'egl0');
});
