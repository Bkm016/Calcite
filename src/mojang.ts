import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { download, hashFile, httpJson } from './net.js';
import type { CalcitePaths } from './paths.js';

export const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';

export interface ManifestVersion {
  id: string;
  /** "release", "snapshot", "old_beta" or "old_alpha". */
  type: string;
  url: string;
  sha1: string;
  releaseTime: string;
}

export interface Manifest {
  latest: { release: string; snapshot: string };
  versions: ManifestVersion[];
}

interface Download {
  url: string;
  sha1: string;
  size: number;
}

export interface VersionJson {
  id: string;
  type: string;
  releaseTime: string;
  javaVersion?: { majorVersion: number; component?: string };
  downloads: { client: Download; client_mappings?: Download; server?: Download };
  assetIndex?: { id: string };
  arguments?: { game?: unknown[]; jvm?: unknown[] };
  minecraftArguments?: string;
}

const MANIFEST_TTL_MS = 10 * 60_000;

export async function getManifest(paths: CalcitePaths, { refresh = false, pinnedId = '' } = {}): Promise<Manifest> {
  const file = join(paths.meta, 'version_manifest_v2.json');
  let offlineFallback = false;
  if (!refresh) {
    try {
      const info = await stat(file);
      const manifest = JSON.parse(await readFile(file, 'utf8')) as Manifest;
      if (Date.now() - info.mtimeMs < MANIFEST_TTL_MS) return manifest;
      // Only an installed, exact version with matching metadata can skip offline retry delays.
      const pinned = pinnedId && manifest.versions.find((v) => v.id === pinnedId);
      if (pinned) {
        const json = join(paths.minecraft, 'versions', pinned.id, `${pinned.id}.json`);
        offlineFallback = (await hashFile(json, 'sha1')) === pinned.sha1;
      }
    } catch {
      // fetch below
    }
  }
  try {
    const manifest = await httpJson<Manifest>(MANIFEST_URL, { offlineFallback });
    await mkdir(paths.meta, { recursive: true });
    await writeFile(file, JSON.stringify(manifest));
    return manifest;
  } catch (err) {
    // offline: fall back to a stale cache
    try {
      return JSON.parse(await readFile(file, 'utf8')) as Manifest;
    } catch {
      throw err;
    }
  }
}

/** Resolves "latest"/"release", "snapshot"/"latest-snapshot" or an exact id. */
export async function resolveVersion(paths: CalcitePaths, spec: string): Promise<ManifestVersion> {
  const manifest = await getManifest(paths, { pinnedId: spec });
  let id = spec;
  if (spec === 'latest' || spec === 'release' || spec === 'latest-release') id = manifest.latest.release;
  if (spec === 'snapshot' || spec === 'latest-snapshot') id = manifest.latest.snapshot;
  const found = manifest.versions.find((v) => v.id === id);
  if (!found) {
    const refreshed = await getManifest(paths, { refresh: true });
    const again = refreshed.versions.find((v) => v.id === id);
    if (!again) throw new Error(`Unknown Minecraft version "${spec}"`);
    return again;
  }
  return found;
}

/** Version JSON, stored where HeadlessMC expects it (minecraft/versions/<id>/<id>.json). */
export async function getVersionJson(paths: CalcitePaths, version: ManifestVersion): Promise<VersionJson> {
  const file = join(paths.minecraft, 'versions', version.id, `${version.id}.json`);
  await download(version.url, file, { sha1: version.sha1 });
  return JSON.parse(await readFile(file, 'utf8')) as VersionJson;
}

/** Downloads the client jar where HeadlessMC expects it. */
export async function ensureClientJar(paths: CalcitePaths, json: VersionJson): Promise<string> {
  const file = join(paths.minecraft, 'versions', json.id, `${json.id}.jar`);
  await download(json.downloads.client.url, file, { sha1: json.downloads.client.sha1 });
  return file;
}

/** Java major version required by the game (versions before 1.17 default to 8). */
export function requiredJavaMajor(json: VersionJson): number {
  return json.javaVersion?.majorVersion ?? 8;
}

/** Whether the game understands --quickPlayMultiplayer (1.20+); older versions use --server/--port. */
export function supportsQuickPlay(json: VersionJson): boolean {
  return JSON.stringify(json.arguments?.game ?? []).includes('quickPlayMultiplayer');
}
