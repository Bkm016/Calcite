import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  VideoRecorder,
  buildFfmpegArgs,
  buildFramebufferFfmpegArgs,
  clampRegion,
  crfToVideoToolboxQuality,
  evenDimension,
  parseFrameRate,
  parseRootGeometry,
  parseWindowGeometry,
  resolveFramebufferEncoder,
  resolveRecordingBackend,
} from '../dist/recorder.js';
import { tempDir } from './helpers.mjs';

test('evenDimension and clampRegion keep capture geometry valid for libx264', () => {
  assert.equal(evenDimension(855), 854);
  assert.equal(evenDimension(854), 854);
  assert.equal(evenDimension(1), 2);
  assert.deepEqual(clampRegion({ x: 10, y: 10, width: 855, height: 481 }, { width: 1280, height: 720 }), {
    x: 10,
    y: 10,
    width: 854,
    height: 480,
    fullScreen: false,
  });
  assert.deepEqual(clampRegion({ x: -5, y: 700, width: 500, height: 100 }, { width: 1280, height: 720 }), {
    x: 0,
    y: 700,
    width: 500,
    height: 20,
    fullScreen: false,
  });
});

test('parseRootGeometry and parseWindowGeometry locate the Minecraft window', () => {
  const rootOut = `
xwininfo: Window id: 0x19e (the root window) (has no name)
  Absolute upper-left X:  0
  Absolute upper-left Y:  0
  Width: 1280
  Height: 720
  -geometry 1280x720+0+0
`;
  const root = parseRootGeometry(rootOut);
  assert.deepEqual(root, { width: 1280, height: 720 });

  const treeOut = `
xwininfo: Window id: 0x19e (the root window) (has no name)
  Root window id: 0x19e (the root window) (has no name)
  2 children:
     0x200001 (has no name): ()  1280x720+0+0  +0+0
     0x400005 "Minecraft* 1.21.11": ("Minecraft* 1.21.11" "Minecraft* 1.21.11")  855x481+213+120  +213+120
`;
  assert.deepEqual(parseWindowGeometry(treeOut, root), {
    x: 213,
    y: 120,
    width: 854,
    height: 480,
    fullScreen: false,
    windowId: '0x400005',
  });
});

test('buildFfmpegArgs switches preset at high fps and parses rational frame rates', () => {
  const region = { x: 213, y: 120, width: 854, height: 480, fullScreen: false };
  const args60 = buildFfmpegArgs({
    display: ':114',
    region,
    output: '/tmp/out.mp4',
    fps: 60,
    crf: 18,
    cursor: false,
  });
  assert.equal(args60[args60.indexOf('-preset') + 1], 'ultrafast');
  assert.equal(args60[args60.indexOf('-draw_mouse') + 1], '0');
  assert.equal(args60[args60.indexOf('-i') + 1], ':114+213,120');

  const args30 = buildFfmpegArgs({
    display: ':99',
    region,
    output: '/tmp/out30.mp4',
    fps: 30,
    crf: 20,
    cursor: true,
  });
  assert.equal(args30[args30.indexOf('-preset') + 1], 'veryfast');
  assert.equal(args30[args30.indexOf('-draw_mouse') + 1], '1');

  assert.equal(parseFrameRate('60/1'), 60);
  assert.equal(parseFrameRate('30000/1001'), 29.97);
  assert.equal(parseFrameRate('0/0'), undefined);
});

test('VideoRecorder toggles render, stops cleanly on q, and rejects concurrent starts', async (t) => {
  const dir = await tempDir(t, 'calcite-rec-');
  const outFile = join(dir, 'clip.mp4');
  const markerFile = join(dir, 'received.txt');
  const renderCalls = [];

  // Tiny node script acting as a fake ffmpeg: writes output file and exits cleanly when 'q' arrives on stdin.
  const fakeScript = `
    const fs = require('node:fs');
    const out = process.argv[process.argv.length - 1];
    fs.writeFileSync(out, Buffer.alloc(1024, 1));
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (chunk.includes('q')) {
        fs.writeFileSync(${JSON.stringify(markerFile)}, 'got-q');
        process.exit(0);
      }
    });
    setInterval(() => {}, 1000);
  `;

  let renderDisabled = true;
  const recorder = new VideoRecorder({
    gameDir: dir,
    platform: 'linux',
    getDisplay: () => ':120',
    isHeadless: () => false,
    isRenderDisabled: async () => renderDisabled,
    setRender: async (enabled) => {
      renderCalls.push(enabled);
      renderDisabled = !enabled;
    },
    findBinary: () => '/usr/bin/ffmpeg',
    detectRegion: async () => ({ x: 0, y: 0, width: 854, height: 480, fullScreen: false }),
    spawnProcess: (_cmd, args, env) =>
      spawn(process.execPath, ['-e', fakeScript, '--', ...args], { env, stdio: ['pipe', 'ignore', 'pipe'] }),
    probeFile: async () => ({ width: 854, height: 480, fps: 60, frames: 42, durationMs: 700, bytes: 1024 }),
  });

  const started = await recorder.start({ output: outFile, fps: 60, crf: 18, warmupMs: 0 });
  assert.equal(started.output, outFile);
  assert.equal(started.display, ':120');
  assert.deepEqual(renderCalls, [true]);

  await assert.rejects(recorder.start({ output: outFile }), { code: 'already_recording' });

  const result = await recorder.stop();
  assert.equal(result.path, outFile);
  assert.equal(result.width, 854);
  assert.equal(result.frames, 42);
  assert.equal(result.bytes, 1024);
  assert.equal(await readFile(markerFile, 'utf8'), 'got-q');
  assert.deepEqual(renderCalls, [true, false]);
  assert.equal(recorder.status(), null);
});

test('VideoRecorder restores render state when ffmpeg exits immediately with an error', async (t) => {
  const dir = await tempDir(t, 'calcite-rec-fail-');
  const renderCalls = [];
  const recorder = new VideoRecorder({
    gameDir: dir,
    platform: 'linux',
    getDisplay: () => ':120',
    isHeadless: () => false,
    isRenderDisabled: async () => true,
    setRender: async (enabled) => renderCalls.push(enabled),
    findBinary: () => '/usr/bin/ffmpeg',
    detectRegion: async () => ({ x: 0, y: 0, width: 640, height: 480, fullScreen: true }),
    spawnProcess: (_cmd, _args, env) =>
      spawn(process.execPath, ['-e', 'process.stderr.write("cannot open display"); process.exit(1);'], {
        env,
        stdio: ['pipe', 'ignore', 'pipe'],
      }),
  });

  await assert.rejects(recorder.start({ output: join(dir, 'bad.mp4'), warmupMs: 0 }), (err) => {
    assert.equal(err.code, 'record_failed');
    assert.match(err.message, /cannot open display/);
    return true;
  });
  assert.deepEqual(renderCalls, [true, false]);
  assert.equal(recorder.status(), null);
});

test('VideoRecorder validates platform, headless mode, missing ffmpeg and options', async (t) => {
  const dir = await tempDir(t, 'calcite-rec-val-');
  const baseHost = {
    gameDir: dir,
    platform: 'linux',
    getDisplay: () => ':99',
    isHeadless: () => false,
    isRenderDisabled: async () => false,
    setRender: async () => undefined,
    findBinary: () => '/usr/bin/ffmpeg',
  };

  await assert.rejects(new VideoRecorder({ ...baseHost, isHeadless: () => true }).start(), { code: 'headless' });
  await assert.rejects(new VideoRecorder({ ...baseHost, platform: 'win32' }).start({ backend: 'x11grab' }), {
    code: 'unsupported_platform',
  });
  await assert.rejects(new VideoRecorder({ ...baseHost, platform: 'darwin' }).start({ backend: 'x11grab' }), {
    code: 'unsupported_platform',
  });
  await assert.rejects(new VideoRecorder(baseHost).start({ backend: 'x11grab', clock: 'fixed' }), { code: 'bad_request' });
  await assert.rejects(new VideoRecorder({ ...baseHost, platform: 'darwin' }).start(), { code: 'unsupported' });
  await assert.rejects(new VideoRecorder({ ...baseHost, findBinary: () => null }).start(), { code: 'missing_dependency' });
  await assert.rejects(new VideoRecorder({ ...baseHost, getDisplay: () => undefined }).start(), { code: 'no_display' });
  await assert.rejects(new VideoRecorder(baseHost).start({ fps: 999 }), { code: 'bad_request' });
  await assert.rejects(new VideoRecorder(baseHost).start({ scale: -1 }), { code: 'bad_request' });
  await assert.rejects(new VideoRecorder(baseHost).stop(), { code: 'not_recording' });
  await writeFile(join(dir, 'noop'), 'ok');
});

test('resolveRecordingBackend preserves Linux x11grab default and picks framebuffer cross-platform or fixed', () => {
  assert.equal(resolveRecordingBackend('auto', 'realtime', 'linux'), 'x11grab');
  assert.equal(resolveRecordingBackend('auto', 'fixed', 'linux'), 'framebuffer');
  assert.equal(resolveRecordingBackend('framebuffer', 'realtime', 'linux'), 'framebuffer');
  assert.equal(resolveRecordingBackend('auto', 'realtime', 'darwin'), 'framebuffer');
  assert.equal(resolveRecordingBackend('auto', 'fixed', 'darwin'), 'framebuffer');
  assert.equal(resolveRecordingBackend('auto', 'realtime', 'win32'), 'framebuffer');
  assert.throws(() => resolveRecordingBackend('x11grab', 'realtime', 'darwin'), { code: 'unsupported_platform' });
  assert.throws(() => resolveRecordingBackend('x11grab', 'fixed', 'linux'), { code: 'bad_request' });
});

test('resolveFramebufferEncoder and buildFramebufferFfmpegArgs pick VideoToolbox on macOS and libx264 elsewhere', () => {
  const macEncs = new Set(['h264_videotoolbox', 'hevc_videotoolbox', 'libx264', 'libx265']);
  assert.equal(
    resolveFramebufferEncoder({ platform: 'darwin', codec: 'auto', width: 1920, height: 1080, availableEncoders: macEncs }),
    'h264_videotoolbox',
  );
  assert.equal(
    resolveFramebufferEncoder({ platform: 'darwin', codec: 'auto', width: 5120, height: 2880, availableEncoders: macEncs }),
    'hevc_videotoolbox',
  );
  assert.equal(
    resolveFramebufferEncoder({
      platform: 'darwin',
      codec: 'auto',
      width: 5120,
      height: 2880,
      availableEncoders: new Set(['h264_videotoolbox', 'libx264']),
    }),
    'libx264',
  );
  assert.equal(
    resolveFramebufferEncoder({ platform: 'darwin', codec: 'hevc', width: 1280, height: 720, availableEncoders: macEncs }),
    'hevc_videotoolbox',
  );
  assert.equal(
    resolveFramebufferEncoder({ platform: 'darwin', codec: 'auto', width: 1280, height: 720, availableEncoders: new Set(['libx264']) }),
    'libx264',
  );
  assert.equal(
    resolveFramebufferEncoder({ platform: 'linux', codec: 'auto', width: 1280, height: 720, availableEncoders: new Set(['libx264']) }),
    'libx264',
  );

  assert.equal(crfToVideoToolboxQuality(0), 100);
  assert.equal(crfToVideoToolboxQuality(20), 65);
  assert.ok(crfToVideoToolboxQuality(18) > crfToVideoToolboxQuality(28));

  const vtArgs = buildFramebufferFfmpegArgs({
    port: 54321,
    width: 1708,
    height: 960,
    output: '/tmp/mac.mp4',
    fps: 60,
    crf: 20,
    encoder: 'hevc_videotoolbox',
    clock: 'realtime',
  });
  assert.equal(vtArgs[vtArgs.indexOf('-f') + 1], 'rawvideo');
  assert.equal(vtArgs[vtArgs.indexOf('-pix_fmt') + 1], 'rgba');
  assert.equal(vtArgs[vtArgs.indexOf('-video_size') + 1], '1708x960');
  assert.equal(vtArgs[vtArgs.indexOf('-i') + 1], 'tcp://127.0.0.1:54321');
  assert.equal(vtArgs[vtArgs.indexOf('-vf') + 1], 'vflip');
  assert.equal(vtArgs[vtArgs.indexOf('-c:v') + 1], 'hevc_videotoolbox');
  assert.equal(vtArgs[vtArgs.indexOf('-q:v') + 1], '65');
  assert.equal(vtArgs[vtArgs.indexOf('-tag:v') + 1], 'hvc1');
  assert.equal(vtArgs[vtArgs.indexOf('-realtime') + 1], 'true');

  const fixedX264 = buildFramebufferFfmpegArgs({
    port: 54322,
    width: 1280,
    height: 720,
    output: '/tmp/fixed.mp4',
    fps: 60,
    crf: 18,
    encoder: 'libx264',
    clock: 'fixed',
  });
  assert.equal(fixedX264.includes('-realtime'), false);
  assert.equal(fixedX264[fixedX264.indexOf('-c:v') + 1], 'libx264');
  assert.equal(fixedX264[fixedX264.indexOf('-crf') + 1], '18');
});

test('VideoRecorder drives framebuffer backend in realtime and fixed-clip modes', async (t) => {
  const dir = await tempDir(t, 'calcite-fb-');
  const outRealtime = join(dir, 'rt.mp4');
  const outFixed = join(dir, 'fixed.mp4');
  const probeCalls = [];
  const renderCalls = [];

  // Fake ffmpeg that connects to the local probe TCP port and finalizes MP4 on clean EOF.
  const fakeRealtime = `
    const fs = require('node:fs');
    const net = require('node:net');
    const iIdx = process.argv.indexOf('-i');
    const port = Number(process.argv[iIdx + 1].split(':').pop());
    const out = process.argv[process.argv.length - 1];
    const sock = net.connect(port, '127.0.0.1');
    // Let the socket close naturally after EOF; exiting here can reset the connection on Windows.
    sock.on('end', () => fs.writeFileSync(out, Buffer.alloc(2048, 2)));
    sock.on('error', (err) => { console.error(err); process.exitCode = 1; });
    sock.resume();
  `;
  const fakeFixed = `
    const fs = require('node:fs');
    const out = process.argv[process.argv.length - 1];
    setTimeout(() => { fs.writeFileSync(out, Buffer.alloc(4096, 3)); process.exit(0); }, 25);
  `;

  let activeServer = null;
  let activeSocket = null;
  t.after(() => {
    activeSocket?.destroy();
    activeServer?.close();
  });
  let nextScript = fakeRealtime;
  let renderDisabled = false;
  const recorder = new VideoRecorder({
    gameDir: dir,
    platform: 'darwin',
    getDisplay: () => undefined,
    isHeadless: () => false,
    isRenderDisabled: async () => renderDisabled,
    setRender: async (enabled) => {
      renderCalls.push(enabled);
      renderDisabled = !enabled;
    },
    findBinary: () => '/opt/homebrew/bin/ffmpeg',
    detectEncoders: async () => new Set(['h264_videotoolbox', 'libx264']),
    startProbeRecording: async (args) => {
      probeCalls.push(['start', args]);
      let port = 49152;
      if (args.clock === 'realtime') {
        activeServer = createServer((s) => {
          activeSocket = s;
        });
        await new Promise((r) => activeServer.listen(0, '127.0.0.1', r));
        port = activeServer.address().port;
      }
      return {
        port,
        width: args.width ?? 1708,
        height: args.height ?? 960,
        framebufferWidth: 1708,
        framebufferHeight: 960,
        windowWidth: 854,
        windowHeight: 480,
        scaleFactor: 2,
        fps: args.fps,
        clock: args.clock,
      };
    },
    stopProbeRecording: async () => {
      probeCalls.push(['stop']);
      const socketClosed = activeSocket ? once(activeSocket, 'close') : undefined;
      activeSocket?.end();
      activeSocket = null;
      if (activeServer) {
        const srv = activeServer;
        activeServer = null;
        await Promise.all([socketClosed, new Promise((r) => srv.close(r))]);
      }
      const lastStart = probeCalls.filter((c) => c[0] === 'start').at(-1)?.[1];
      const isFixed = lastStart?.clock === 'fixed';
      return {
        capturedFrames: 60,
        writtenFrames: 60,
        droppedFrames: isFixed ? 0 : 1,
        ...(isFixed
          ? { firstVirtualTimeNanos: '9820000000000001', lastVirtualTimeNanos: '9820000983333334', frameStartLead: 1, limiterChanged: true }
          : {}),
        clock: isFixed ? 'fixed' : 'realtime',
        fps: 60,
        width: isFixed ? 1280 : 1708,
        height: isFixed ? 720 : 960,
      };
    },
    spawnProcess: (_cmd, args, env) => {
      probeCalls.push(['ffmpeg', args]);
      return spawn(process.execPath, ['-e', nextScript, '--', ...args], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    },
    probeFile: async () => ({ width: 1708, height: 960, fps: 60, frames: 60, durationMs: 1000, bytes: 2048 }),
  });

  // 1) Realtime on macOS (already rendering -> setRender not touched, VideoToolbox selected)
  const status = await recorder.start({ output: outRealtime, fps: 60, warmupMs: 0 });
  assert.equal(status.backend, 'framebuffer');
  assert.equal(status.clock, 'realtime');
  assert.equal(status.encoder, 'h264_videotoolbox');
  assert.equal(status.scaleFactor, 2);
  assert.deepEqual(renderCalls, []);

  // Wait for the connection instead of assuming ffmpeg connected during the startup check.
  if (!activeSocket) await once(activeServer, 'connection', { signal: AbortSignal.timeout(5000) });
  const stopResult = await recorder.stop();
  assert.equal(stopResult.backend, 'framebuffer');
  assert.equal(stopResult.clock, 'realtime');
  assert.equal(stopResult.encoder, 'h264_videotoolbox');
  assert.equal(stopResult.droppedFrames, 1);
  assert.equal(stopResult.frames, 60);
  assert.deepEqual(renderCalls, []);

  // 2) Fixed-timestep clip with render initially off -> enables render, requests maxFrames, restores render
  renderDisabled = true;
  nextScript = fakeFixed;
  const fixedResult = await recorder.recordFixedClip(1000, { output: outFixed, fps: 60, width: 1280, height: 720, pace: false });
  assert.equal(fixedResult.backend, 'framebuffer');
  assert.equal(fixedResult.clock, 'fixed');
  assert.equal(fixedResult.frames, 60);
  const fixedStart = probeCalls.filter((c) => c[0] === 'start')[1][1];
  assert.equal(fixedStart.clock, 'fixed');
  assert.equal(fixedStart.maxFrames, 60);
  assert.equal(fixedStart.pace, false);
  assert.equal(fixedResult.firstVirtualTimeNanos, '9820000000000001');
  assert.equal(fixedResult.lastVirtualTimeNanos, '9820000983333334');
  assert.equal(fixedResult.frameStartLead, 1);
  assert.equal(fixedResult.limiterChanged, true);
  assert.equal(fixedStart.width, 1280);
  assert.equal(fixedStart.height, 720);
  assert.deepEqual(renderCalls, [true, false]);
});

test('VideoRecorder rejects failed/short fixed clips, serializes concurrent starts, and preserves render restore across crashes', async (t) => {
  const dir = await tempDir(t, 'calcite-rec-edge-');

  // 1) Fixed clip fails when ffmpeg exits non-zero or produces fewer than target frames.
  const crashScript = `
    const fs = require('node:fs');
    const out = process.argv[process.argv.length - 1];
    fs.writeFileSync(out, Buffer.alloc(128, 1));
    setTimeout(() => { process.stderr.write('encoder died'); process.exit(1); }, 260);
  `;
  const renderCalls1 = [];
  let renderOff1 = true;
  const failingRec = new VideoRecorder({
    gameDir: dir,
    platform: 'darwin',
    getDisplay: () => undefined,
    isHeadless: () => false,
    isRenderDisabled: async () => renderOff1,
    setRender: async (en) => {
      renderCalls1.push(en);
      renderOff1 = !en;
    },
    findBinary: () => '/opt/homebrew/bin/ffmpeg',
    detectEncoders: async () => new Set(['libx264']),
    startProbeRecording: async (args) => ({
      port: 49200,
      width: 854,
      height: 480,
      framebufferWidth: 854,
      framebufferHeight: 480,
      windowWidth: 854,
      windowHeight: 480,
      scaleFactor: 1,
      fps: args.fps,
      clock: args.clock,
    }),
    stopProbeRecording: async () => ({
      capturedFrames: 7,
      writtenFrames: 7,
      droppedFrames: 0,
      clock: 'fixed',
      fps: 60,
      width: 854,
      height: 480,
    }),
    spawnProcess: (_cmd, args, env) =>
      spawn(process.execPath, ['-e', crashScript, '--', ...args], { env, stdio: ['pipe', 'ignore', 'pipe'] }),
    probeFile: async () => ({ width: 854, height: 480, fps: 60, frames: 7, durationMs: 117, bytes: 128 }),
  });

  await assert.rejects(failingRec.recordFixedClip(3000, { output: join(dir, 'short.mp4'), fps: 60, warmupMs: 0 }), {
    code: 'record_failed',
  });
  assert.deepEqual(renderCalls1, [true, false]);

  // 2) Concurrent start() calls must not disable render for the winning session.
  const stayAlive = `
    const fs = require('node:fs');
    const out = process.argv[process.argv.length - 1];
    fs.writeFileSync(out, Buffer.alloc(512, 1));
    process.stdin.on('data', (c) => { if (c.toString().includes('q')) process.exit(0); });
    setInterval(() => {}, 1000);
  `;
  const renderCalls2 = [];
  let renderOff2 = true;
  const concRec = new VideoRecorder({
    gameDir: dir,
    platform: 'linux',
    getDisplay: () => ':99',
    isHeadless: () => false,
    isRenderDisabled: async () => {
      await new Promise((r) => setTimeout(r, 15));
      return renderOff2;
    },
    setRender: async (en) => {
      renderCalls2.push(en);
      renderOff2 = !en;
    },
    findBinary: () => '/usr/bin/ffmpeg',
    detectRegion: async () => ({ x: 0, y: 0, width: 854, height: 480, fullScreen: false }),
    spawnProcess: (_cmd, args, env) =>
      spawn(process.execPath, ['-e', stayAlive, '--', ...args], { env, stdio: ['pipe', 'ignore', 'pipe'] }),
    probeFile: async () => ({ width: 854, height: 480, fps: 30, frames: 30, durationMs: 1000, bytes: 512 }),
  });

  const [r1, r2] = await Promise.allSettled([
    concRec.start({ output: join(dir, 'a.mp4'), warmupMs: 0 }),
    concRec.start({ output: join(dir, 'b.mp4'), warmupMs: 0 }),
  ]);
  assert.equal(r1.status, 'fulfilled');
  assert.equal(r2.status, 'rejected');
  assert.equal(r2.reason.code, 'already_recording');
  assert.equal(renderOff2, false, 'losing concurrent start must not turn off render');
  assert.deepEqual(renderCalls2, [true]);
  await concRec.stop();
  assert.deepEqual(renderCalls2, [true, false]);

  // 3) Unexpected ffmpeg exit followed by a new start+stop still restores original render=off.
  const renderCalls3 = [];
  let renderOff3 = true;
  let spawnCount = 0;
  const crashThenOk = new VideoRecorder({
    gameDir: dir,
    platform: 'linux',
    getDisplay: () => ':99',
    isHeadless: () => false,
    isRenderDisabled: async () => renderOff3,
    setRender: async (en) => {
      renderCalls3.push(en);
      renderOff3 = !en;
    },
    findBinary: () => '/usr/bin/ffmpeg',
    detectRegion: async () => ({ x: 0, y: 0, width: 854, height: 480, fullScreen: false }),
    spawnProcess: (_cmd, args, env) => {
      spawnCount++;
      const script = spawnCount === 1 ? 'setTimeout(() => process.exit(1), 240);' : stayAlive;
      return spawn(process.execPath, ['-e', script, '--', ...args], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    },
    probeFile: async () => ({ width: 854, height: 480, fps: 30, frames: 30, durationMs: 1000, bytes: 512 }),
  });
  await crashThenOk.start({ output: join(dir, 'c1.mp4'), warmupMs: 0 });
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(crashThenOk.status(), null);
  await crashThenOk.start({ output: join(dir, 'c2.mp4'), warmupMs: 0 });
  await crashThenOk.stop();
  assert.equal(renderOff3, true, 'render must be restored to off after second session stops');
  assert.deepEqual(renderCalls3, [true, false]);
});

test('framebuffer honors an explicit x264 thread budget and rejects invalid budgets before starting', async () => {
  const args = buildFramebufferFfmpegArgs({
    width: 1920,
    height: 1080,
    port: 5555,
    clock: 'fixed',
    encoder: 'libx264',
    fps: 60,
    threads: 10,
    crf: 13,
    output: 'test.mp4',
  });
  assert.equal(args[args.indexOf('-threads') + 1], '10');
  const recorder = new VideoRecorder({ gameDir: '.', isHeadless: () => false });
  await assert.rejects(recorder.start({ threads: -1 }), /threads must/);
});
