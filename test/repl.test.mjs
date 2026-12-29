import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { execute, formatSurroundings } from '../dist/repl.js';
import { tempDir } from './helpers.mjs';

/** Records every client call; methods return whatever {@code results} has for them. */
function fakeClient(results = {}) {
  const calls = [];
  const client = new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args) => {
          calls.push([method, ...args]);
          return Promise.resolve(results[method]);
        },
    },
  );
  return { client, calls };
}

test('chat and slash commands go to the client', async () => {
  const { client, calls } = fakeClient();
  assert.equal(await execute(client, 'hello there'), undefined);
  assert.equal(await execute(client, '/time set day'), undefined);
  assert.deepEqual(calls, [
    ['chat', 'hello there'],
    ['command', 'time set day'],
  ]);
});

test('commands parse their arguments', async () => {
  const { client, calls } = fakeClient();
  await execute(client, ':goto 10 -20');
  await execute(client, ':lookat 1 2 3');
  await execute(client, ':use 4 5 6 10');
  await execute(client, ':move forward,jump 5');
  await execute(client, ':transfer oak_log 3 inventory');
  await execute(client, ':call ext:hello {"name": "a b"}');
  await execute(client, ':record start /tmp/demo.mp4 60 18');
  await execute(client, ':record start /tmp/fb.mp4 backend=framebuffer clock=fixed fps=60 width=1280 height=720 scale=logical codec=hevc');
  await execute(client, ':record status');
  await execute(client, ':record stop');
  await execute(client, ':record clip 2.5 /tmp/clip.mp4 30');
  await execute(client, ':record clip 3 /tmp/fixed.mp4 --backend framebuffer --clock fixed --fps 60');
  await execute(client, ':record run /tmp/story.json /tmp/out.mp4 60 backend=framebuffer clock=fixed');
  await execute(client, ':focus');
  await execute(client, ':mouse 426 158 0.4');
  await execute(client, ':mclick 530 316 3');
  await execute(client, ':key Escape 2');
  await execute(client, ':pan 45 -10 0.5');
  assert.deepEqual(calls, [
    ['walkTo', 10, -20, { y: undefined }],
    ['look', { x: 1, y: 2, z: 3 }],
    ['use', { block: { x: 4, y: 5, z: 6 }, holdTicks: 10 }],
    ['move', { forward: true, jump: true }, { ticks: 5 }],
    ['transfer', 'oak_log', { count: 3, to: 'inventory' }],
    ['call', 'ext:hello', { name: 'a b' }],
    ['startRecording', { output: '/tmp/demo.mp4', fps: 60, crf: 18 }],
    [
      'startRecording',
      { output: '/tmp/fb.mp4', backend: 'framebuffer', clock: 'fixed', fps: 60, width: 1280, height: 720, scale: 'logical', codec: 'hevc' },
    ],
    ['recording'],
    ['stopRecording'],
    ['recordClip', 2500, { output: '/tmp/clip.mp4', fps: 30 }],
    ['recordClip', 3000, { output: '/tmp/fixed.mp4', backend: 'framebuffer', clock: 'fixed', fps: 60 }],
    ['runStoryboard', '/tmp/story.json', { output: '/tmp/out.mp4', fps: 60, backend: 'framebuffer', clock: 'fixed' }],
    ['focusWindow'],
    ['mouseMove', 426, 158, { durationMs: 400 }],
    ['mouseClick', { x: 530, y: 316, button: 3 }],
    ['keyPress', 'Escape', { repeat: 2 }],
    ['panLook', { dyaw: 45, dpitch: -10, durationMs: 500 }],
  ]);
});

test('results print as text or JSON', async () => {
  const { client } = fakeClient({ state: { health: 20 }, entities: [{ id: 7, type: 'pig', x: 1, y: 2, z: 3 }] });
  assert.equal(await execute(client, ':state'), '{\n  "health": 20\n}');
  assert.equal(await execute(client, ':ents'), '7\tpig\t\t1.0 2.0 3.0');
  assert.match(await execute(client, ':help'), /^ {2}:goto <x> <z> \[y\] +walk there along a path$/m);
});

test('bad input reports usage', async () => {
  const { client, calls } = fakeClient();
  await assert.rejects(execute(client, ':goto 10'), { code: 'bad_request', message: 'usage: :goto <x> <z> [y]' });
  await assert.rejects(execute(client, ':dig 1 two 3'), { code: 'bad_request' });
  await assert.rejects(execute(client, ':wait -1'), { code: 'bad_request' });
  await assert.rejects(execute(client, ':record start backend=nope'), { code: 'bad_request' });
  await assert.rejects(execute(client, ':record start clock=turbo'), { code: 'bad_request' });
  await assert.rejects(execute(client, ':record start unknown=1'), { code: 'bad_request' });
  await assert.rejects(execute(client, ':nope'), { code: 'unknown_command' });
  await assert.rejects(execute(client, ':toString'), { code: 'unknown_command' });
  assert.deepEqual(calls, []);
});

test(':wait pauses and :shot creates parent directories', async (t) => {
  const dir = await tempDir(t, 'calcite-repl-');
  const out = join(dir, 'nested/sub/snap.png');
  const { client } = fakeClient({ screenshot: { png: Buffer.from([0x89, 0x50, 0x4e, 0x47]) } });
  assert.equal(await execute(client, ':wait 0.01'), undefined);
  const reply = await execute(client, `:shot ${out}`);
  assert.match(reply, /saved .*snap\.png \(4 bytes\)/);
  assert.equal((await stat(out)).size, 4);
});

test('formatSurroundings', () => {
  const text = formatSurroundings({
    x: 1,
    y: 64,
    z: -2.5,
    facing: 'north',
    biome: 'plains',
    dimension: 'overworld',
    timeOfDay: 1000,
    standingOn: 'grass_block',
    map: ['.#', '@.'],
    legend: '@ you, # stone',
    blocks: [{ id: 'stone', count: 3, nearest: [0, 63, 0] }],
    entities: [{ id: 9, type: 'cow', name: 'Bess', distance: 4 }],
  });
  assert.deepEqual(text.split('\n'), [
    '1.0 64.0 -2.5 facing north in plains (overworld), time 1000',
    'standing on grass_block',
    '  .#',
    '  @.',
    '  @ you, # stone',
    '    3  stone  nearest 0 63 0',
    'entity 9 cow "Bess" at 4m',
  ]);
});

test('offline recording flags keep false and preserve output FPS', async () => {
  const { client, calls } = fakeClient();
  await execute(client, ':record clip 5 a.mp4 clock=fixed fps=60 --no-pace --threads 8');
  assert.deepEqual(calls, [['recordClip', 5000, { clock: 'fixed', fps: 60, pace: false, threads: 8, output: 'a.mp4' }]]);
  await assert.rejects(execute(client, ':record start pace=typo'), /Invalid pace/);
});

test('fixed command overrides launch defaults and fast stills skip section settling', async () => {
  const { client, calls } = fakeClient();
  await execute(client, ':record start v.mp4 clock=fixed pace=true', { pace: false, threads: 6 });
  await execute(client, ':shot preview.png --fast');
  assert.deepEqual(calls, [
    ['startRecording', { output: 'v.mp4', clock: 'fixed', pace: true, threads: 6 }],
    ['screenshotTo', 'preview.png', { settleFrames: 1, waitSections: false }],
  ]);
});
