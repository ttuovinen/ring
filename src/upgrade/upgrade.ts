import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { RingError } from "../core/types.ts";

/** Where releases are published. */
export const REPO = "ttuovinen/ring";

// Production always uses GitHub. Tests inject their own endpoints directly.
const releases = {
  latest: `https://api.github.com/repos/${REPO}/releases/latest`,
  download: `https://github.com/${REPO}/releases/download`,
};

/** The release asset for this machine, e.g. `ring-darwin-arm64`. */
export function assetName(platform = process.platform, arch = process.arch): string {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (!os || !cpu) throw new RingError(`There is no ring release for ${platform}/${arch}.`);
  return `ring-${os}-${cpu}`;
}

/** Compare "v1.2.3" / "1.2.3" versions: negative when a < b. Pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, "").split("-")[0]!.split(".").map(Number);
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

async function get(url: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": "ring-upgrade", Accept: "application/vnd.github+json, */*" },
      redirect: "follow",
    });
  } catch (err) {
    throw new RingError(`Couldn't reach ${new URL(url).host}: ${(err as Error).message}`);
  }
  if (!res.ok) throw new RingError(`${url} answered ${res.status} ${res.statusText}.`);
  return res;
}

/** The newest release's tag, e.g. "v0.2.0". */
export async function latestTag(source = releases): Promise<string> {
  const body = (await (await get(source.latest)).json()) as { tag_name?: unknown };
  if (typeof body.tag_name !== "string") throw new RingError("The latest release has no tag.");
  return body.tag_name;
}

export interface UpgradeCheck {
  current: string;
  latest: string;
  /** True when the latest release is newer than the running version. */
  newer: boolean;
}

export async function checkForUpgrade(current: string, source = releases): Promise<UpgradeCheck> {
  const latest = await latestTag(source);
  return { current, latest: latest.replace(/^v/, ""), newer: compareVersions(latest, current) > 0 };
}

/**
 * Download `tag`'s binary for this machine, check it against the release's SHA256SUMS, and
 * replace the file at `target` in one step. The old binary is untouched if anything fails.
 */
export async function installRelease(
  tag: string,
  target: string,
  source = releases,
  asset = assetName(),
): Promise<void> {
  const dir = dirname(target);
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    throw new RingError(
      `${dir} isn't writable, so ring can't replace itself there. Re-run the install script (it can install elsewhere with RING_INSTALL_DIR) or fix the folder's permissions.`,
    );
  }
  const url = `${source.download}/${tag}`;
  const [binary, sums] = await Promise.all([get(`${url}/${asset}`), get(`${url}/SHA256SUMS`)]);
  const bytes = new Uint8Array(await binary.arrayBuffer());
  const want = (await sums.text())
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find(([, name]) => name === asset)?.[0];
  const got = createHash("sha256").update(bytes).digest("hex");
  if (!want || want !== got)
    throw new RingError(`The downloaded ${asset} doesn't match its checksum; nothing was changed.`);

  // Same folder as the target, so the rename below is atomic and never crosses filesystems.
  const staged = join(dir, `.${basename(target)}.${crypto.randomUUID()}.new`);
  const fd = openSync(staged, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fchmodSync(fd, 0o755);
    } finally {
      closeSync(fd);
    }
    const check = Bun.spawnSync([staged, "--version"], {
      env: { ...process.env, RING_DB: join(dir, ".ring-upgrade-check.db") },
    });
    const reported = check.stdout.toString().trim();
    if (check.exitCode !== 0 || reported !== tag.replace(/^v/, "")) {
      throw new RingError(
        `The downloaded binary didn't report version ${tag.replace(/^v/, "")} (it said "${reported}"); nothing was changed.`,
      );
    }
    renameSync(staged, target); // A running ring keeps its old file open; new commands get the new one.
  } finally {
    rmSync(staged, { force: true });
  }
}

/** The path of the running compiled binary, with symlinks resolved. */
export const runningBinary = () => realpathSync(process.execPath);
