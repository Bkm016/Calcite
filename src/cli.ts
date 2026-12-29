#!/usr/bin/env node
import { Command, InvalidArgumentError, Option } from 'commander';
import { listAccounts, removeAccount, startLogin } from './accounts.js';
import { Client, defaultUsername, installVersion, type Account, type GameEvent, type GpuMode, type RenderMode } from './client.js';
import { hasSharedLib, which } from './display.js';
import { createSystemGpuProbe, inspectLinuxGpuEnvironment } from './gpu.js';
import { findJavaInstalls } from './java.js';
import { setLogLevel } from './log.js';
import { getManifest } from './mojang.js';
import { resolvePaths } from './paths.js';
import { detectAvailableEncoders } from './recorder.js';
import { runRepl } from './repl.js';
import { VERSION } from './version.js';

const out = (line = '') => process.stdout.write(`${line}\n`);

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError('must be a positive integer');
  return n;
}

function fail(err: unknown): never {
  const e = err as Error & { code?: string };
  process.stderr.write(`error${e.code ? ` [${e.code}]` : ''}: ${e.message}\n`);
  process.exit(1);
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

interface LaunchOptions {
  name: string;
  mcVersion: string;
  loader?: string;
  mod: string[];
  ext: string[];
  world?: string;
  gameMode: 'survival' | 'creative' | 'hardcore';
  seed?: string;
  username?: string;
  microsoft?: string | true;
  render?: RenderMode;
  headlessIdle?: boolean;
  background: boolean;
  gpu: GpuMode;
  java?: string;
  javaDownload: boolean;
  processors?: number;
  pace: boolean;
  threads?: number;
  memory: string;
  reconnect: boolean;
}

const program = new Command()
  .name('calcite')
  .description('Run real Minecraft clients headlessly for testing and AI agents')
  .version(VERSION, '--version') // -V is the launch command's --mc-version
  .option('-v, --verbose', 'debug logging')
  .hook('preAction', (cmd) => {
    if (cmd.opts<{ verbose?: boolean }>().verbose) setLogLevel('debug');
  });

program
  .command('launch')
  .description('Launch a client and control it from the terminal')
  .argument('[server]', 'host[:port] to join')
  .option('-n, --name <name>', 'client / instance name', 'calcite')
  .option('-V, --mc-version <version>', 'Minecraft version, "release" or "snapshot"', 'release')
  .option('-l, --loader <loader>', 'mod loader: fabric, forge or neoforge, optionally @version (e.g. fabric@0.19.5)')
  .option('--mod <spec>', 'mod jar, folder, URL or modrinth:<project>[@version] (repeatable; needs --loader)', collect, [])
  .option('--ext <jar>', 'probe extension jar or URL (repeatable)', collect, [])
  .option('-w, --world <name>', 'play singleplayer in this world (created when missing) instead of joining a server')
  .addOption(new Option('--game-mode <mode>', 'game mode of a new world').choices(['survival', 'creative', 'hardcore']).default('survival'))
  .option('--seed <seed>', 'seed of a new world')
  .option('-u, --username <name>', 'offline username (default: the client name)')
  .option('-m, --microsoft [account]', 'use a stored Microsoft account (primary one, or by name)')
  .addOption(
    new Option('-r, --render <mode>', 'renderer mode (default: always on macOS interactive, on-demand elsewhere)').choices([
      'on-demand',
      'always',
      'off',
    ]),
  )
  .option('--headless-idle', 'skip idle world drawing with --render off (crosshair updates at tick rate)')
  .option('--background', 'unattended background mode (hides window on macOS, prefers Xvfb on Linux)', false)
  .option(
    '--gpu <mode>',
    'Linux GPU rendering: auto, off, /dev/dri/renderD*, egl[N], index, vendor (nvidia|amd|intel), or xorg[:<target>]',
    'auto',
  )
  .option('--java <path>', 'java executable to use')
  .option('--no-java-download', 'never download a Java runtime')
  .option('--processors <count>', 'limit JVM active processors for shared hosts', positiveInt)
  .option('--no-pace', 'run fixed-clock recordings at full speed (offline)')
  .option('--threads <count>', 'default software encoding threads for :record', positiveInt)
  .option('--memory <size>', 'max heap, e.g. 2G', '2G')
  .option('--no-reconnect', 'do not rejoin after a disconnect or crash')
  .action(async (server: string | undefined, o: LaunchOptions) => {
    const account: Account = o.microsoft
      ? { type: 'microsoft', name: typeof o.microsoft === 'string' ? o.microsoft : undefined }
      : { type: 'offline', username: o.username ?? defaultUsername(o.name) };
    const client = new Client({
      name: o.name,
      version: o.mcVersion,
      loader: o.loader,
      mods: o.mod,
      extensions: o.ext,
      server,
      world: o.world ? { name: o.world, gameMode: o.gameMode, seed: o.seed } : undefined,
      account,
      render: o.render,
      headlessIdle: o.headlessIdle,
      background: o.background,
      gpu: o.gpu,
      javaPath: o.java,
      allowJavaDownload: o.javaDownload,
      memory: o.memory,
      jvmArgs: o.processors ? [`-XX:ActiveProcessorCount=${o.processors}`] : undefined,
      reconnect: o.reconnect,
    });
    client.on('phase', (p) => process.stderr.write(`[${p}]\n`));
    client.on('chat', (c) => out(c.message));
    client.on('event', (e: GameEvent) => process.stderr.write(`[${e.name}] ${JSON.stringify(e.data)}\n`));
    let stopping = false;
    const stop = async (code = 0) => {
      if (stopping) return;
      stopping = true;
      await client.stop();
      process.exit(code);
    };
    process.once('SIGINT', () => void stop(130));
    process.once('SIGTERM', () => void stop(143));
    try {
      const status = await client.start();
      if (status.gpu) {
        const g = status.gpu;
        const dev = g.device ? ` (${g.device})` : '';
        const gl = g.renderer || g.vendor ? ` — GL_RENDERER="${g.renderer ?? '?'}" GL_VENDOR="${g.vendor ?? '?'}"` : '';
        const fb = g.fallbackReason ? ` — ${g.fallbackReason}` : '';
        process.stderr.write(`[gpu] ${g.backend}${dev}${gl}${fb}\n`);
      }
    } catch (err) {
      process.stderr.write(
        client
          .logsSince({ limit: 30 })
          .map((l) => `  ${l.line}`)
          .join('\n') + '\n',
      );
      await client.stop();
      fail(err);
    }
    await runRepl(client, { ...(o.pace ? {} : { pace: false }), ...(o.threads ? { threads: o.threads } : {}) });
    await stop();
  });

program
  .command('install')
  .description('Download a version (client, libraries, assets, Java, mod loader) without launching')
  .argument('[version]', 'version id, "release" or "snapshot"', 'release')
  .option('-l, --loader <loader>', 'also install a mod loader: fabric, forge or neoforge, optionally @version')
  .option('--java <path>', 'java executable to use')
  .action(async (version: string, o: { loader?: string; java?: string }) => {
    try {
      const r = await installVersion(version, { loader: o.loader, javaPath: o.java, onLine: (l) => process.stderr.write(`  ${l}\n`) });
      out(`installed ${r.id}${r.loader ? ` with ${r.loader}` : ''} (java ${r.java}; probe ${r.probe})`);
    } catch (err) {
      fail(err);
    }
  });

program
  .command('versions')
  .description('List Minecraft versions')
  .addOption(
    new Option('-t, --type <type>', 'version type').choices(['release', 'snapshot', 'old_beta', 'old_alpha', 'all']).default('release'),
  )
  .option('-l, --limit <n>', 'how many', positiveInt, 20)
  .action(async (o: { type: string; limit: number }) => {
    try {
      const manifest = await getManifest(resolvePaths());
      out(`latest release ${manifest.latest.release}, snapshot ${manifest.latest.snapshot}`);
      for (const v of manifest.versions.filter((v) => o.type === 'all' || v.type === o.type).slice(0, o.limit)) {
        out(`${v.id.padEnd(24)} ${v.type.padEnd(9)} ${v.releaseTime.slice(0, 10)}`);
      }
    } catch (err) {
      fail(err);
    }
  });

program
  .command('login')
  .description('Log in with a Microsoft account (device code); the login is saved and refreshed automatically')
  .action(async () => {
    try {
      const handle = await startLogin(resolvePaths());
      process.once('SIGINT', () => void handle.cancel().then(() => process.exit(130)));
      out(`Open this URL in a browser and sign in:\n\n  ${await handle.url}\n`);
      out(`Logged in as ${await handle.done}`);
    } catch (err) {
      fail(err);
    }
  });

program
  .command('accounts')
  .description('List saved Microsoft accounts')
  .action(async () => {
    try {
      const accounts = await listAccounts(resolvePaths());
      if (!accounts.length) out('No saved accounts. Run `calcite login`.');
      for (const a of accounts) out(`${a.primary ? '*' : ' '} ${a.name}${a.uuid ? `  ${a.uuid}` : ''}`);
    } catch (err) {
      fail(err);
    }
  });

program
  .command('logout')
  .description('Remove a saved Microsoft account')
  .argument('<account>', 'profile name')
  .action(async (name: string) => {
    try {
      if (!(await removeAccount(resolvePaths(), name)))
        fail(Object.assign(new Error(`No saved account named "${name}"`), { code: 'unknown_account' }));
      out(`Removed ${name}`);
    } catch (err) {
      fail(err);
    }
  });

program
  .command('doctor')
  .description('Check the environment')
  .action(async () => {
    const paths = resolvePaths();
    out(`calcite ${VERSION} on node ${process.versions.node} (${process.platform}/${process.arch})`);
    out(`home:  ${paths.home}`);
    out(`probe: ${paths.probe}`);
    const javas = await findJavaInstalls(paths);
    out(`java:  ${javas.length ? '' : 'none found (will be downloaded on demand)'}`);
    for (const j of javas) out(`  ${String(j.major).padStart(2)}  ${j.version.padEnd(12)} ${j.path}`);
    if (process.platform === 'linux') {
      const xvfb = which('Xvfb');
      out(`xvfb:  ${xvfb ?? 'missing — needed for screenshots without a display (apt install xvfb libgl1-mesa-dri libegl1 libegl-mesa0)'}`);
      const gpuDiag = inspectLinuxGpuEnvironment(createSystemGpuProbe({ which, hasSharedLib }));
      out(
        `egl:   ${gpuDiag.hasLibEgl ? `ok (ICD: ${gpuDiag.eglVendors.join(', ') || 'none found'})` : 'missing — needed for GPU EGL and Minecraft 26.x on Xvfb (apt install libegl1 libegl-mesa0)'}`,
      );
      out(
        `virtualgl: ${gpuDiag.vglrun ? `${gpuDiag.vglrun}${gpuDiag.vglVersion ? ` (v${gpuDiag.vglVersion})` : ''}` : 'missing — install VirtualGL 3.1.5+ for hardware GPU acceleration on Xvfb'}`,
      );
      if (gpuDiag.vglVersionWarning) out(`  warn: ${gpuDiag.vglVersionWarning}`);
      if (gpuDiag.vglEglDevices) {
        out(`  eglinfo: ${gpuDiag.vglEglDevices.map((e) => `${e.id}=${e.driPath ?? 'software'}`).join(', ') || 'none'}`);
      }
      out(`xorg:  ${gpuDiag.xorg ?? 'missing (optional NVIDIA headless Xorg fallback)'}`);
      out(`gpu devices: ${gpuDiag.devices.length ? '' : 'none found under /dev/dri'}`);
      for (const d of gpuDiag.devices) {
        const flags = [
          d.cardNode ? `card=${d.cardNode.split('/').at(-1)}` : undefined,
          d.vendor,
          d.driver ? `driver=${d.driver}` : undefined,
          d.pciSlot ? `pci=${d.pciSlot}` : undefined,
          d.software ? 'software' : d.metadataUnknown ? 'unknown' : d.discrete ? 'discrete' : 'integrated',
          d.accessible ? 'rw' : 'NO RW ACCESS (usermod -aG render,video $USER)',
        ]
          .filter(Boolean)
          .join(', ');
        out(`  ${d.renderNode}  ${flags}`);
      }
      if (gpuDiag.autoPlan.backend === 'virtualgl') {
        const via =
          gpuDiag.autoPlan.vglDisplay && gpuDiag.autoPlan.vglDisplay !== gpuDiag.autoPlan.device
            ? ` via ${gpuDiag.autoPlan.vglDisplay}`
            : '';
        out(`gpu (auto): virtualgl on ${gpuDiag.autoPlan.device ?? 'egl'}${via}`);
      } else {
        out(`gpu (auto): ${gpuDiag.autoPlan.backend}${gpuDiag.autoPlan.fallbackReason ? ` — ${gpuDiag.autoPlan.fallbackReason}` : ''}`);
      }
      out(`display: ${process.env.DISPLAY ?? 'none (a virtual one will be started)'}`);
    }
    const ffmpeg = which('ffmpeg');
    if (ffmpeg) {
      const encoders = await detectAvailableEncoders(ffmpeg);
      const hw = ['h264_videotoolbox', 'hevc_videotoolbox'].filter((e) => encoders.has(e));
      out(`ffmpeg: ${ffmpeg}${hw.length ? ` (VideoToolbox: ${hw.join(', ')})` : ''}`);
    } else {
      out('ffmpeg: missing — needed for video recording');
    }
    if (process.platform === 'darwin') {
      out(
        'macos: rendering/screenshots/recording require a Microsoft account (`calcite login`; HeadlessMC restricts offline rendering to Linux Xvfb)',
      );
    }
    try {
      const accounts = await listAccounts(paths);
      out(`accounts: ${accounts.map((a) => a.name).join(', ') || 'none'}`);
    } catch (err) {
      out(`accounts: unreadable (${(err as Error).message})`);
    }
    try {
      const m = await getManifest(paths, { refresh: true });
      out(`mojang: reachable (latest ${m.latest.release})`);
    } catch (err) {
      out(`mojang: UNREACHABLE (${(err as Error).message})`);
    }
  });

program
  .command('mcp')
  .description('Run the MCP server on stdio')
  .addOption(new Option('-r, --render <mode>', 'default renderer mode').choices(['on-demand', 'always', 'off']))
  .option('--background', 'default unattended background mode for launched clients')
  .option('--gpu <mode>', 'default Linux GPU rendering mode (auto, off, or device)')
  .option('--processors <count>', 'limit JVM active processors for shared hosts', positiveInt)
  .option('--memory <size>', 'default max heap')
  .option('--ext <jar>', 'probe extension jar or URL loaded into every client (repeatable)', collect, [])
  .action(async (o: { render?: RenderMode; background?: boolean; gpu?: GpuMode; memory?: string; processors?: number; ext: string[] }) => {
    // Load the SDK and tool schemas only for the MCP server.
    const { runMcpStdio } = await import('./mcp/index.js');
    // stdout belongs to the protocol; logs go to stderr
    await runMcpStdio({
      defaults: {
        render: o.render,
        background: o.background,
        gpu: o.gpu,
        memory: o.memory,
        jvmArgs: o.processors ? [`-XX:ActiveProcessorCount=${o.processors}`] : undefined,
        extensions: o.ext.length ? o.ext : undefined,
      },
    });
  });

program.parseAsync().catch(fail);
