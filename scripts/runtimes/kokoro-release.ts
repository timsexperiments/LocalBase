import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { unzipSync } from "fflate";
import { extract as tarExtractor } from "tar-stream";
import { z } from "zod";
import {
  digestFile,
  packageFiles,
  packagePath,
  verifyInventory,
} from "../../runtimes/kokoro/inventory";
import sources from "../../runtimes/kokoro/sources.json";
import { readSdArchiveEntries } from "./sd-release/archive-reader";
import { parseChecksumFile } from "./lib/checksum";
import { parseManagedRuntimeManifest } from "./lib/manifest";
import { chunkBytes } from "./lib/stream-bytes";
import {
  expectedDownloadUrl,
  repositorySchema,
} from "./whisper-release/contracts";
import {
  archiveName,
  kokoroArtifactSchema,
  kokoroInvocation,
  kokoroReleaseManifestSchema,
  kokoroTagSchema,
  kokoroTargetSchema,
  verifyBunNotices,
  verifyDependencyLicenses,
  verifyKokoroLicenses,
  type KokoroArtifact,
  type KokoroTarget,
} from "./kokoro-package-contract";

const runtimeSource = resolve(import.meta.dir, "../../runtimes/kokoro");
const lockSchema = z
  .object({
    packages: z.record(
      z.string(),
      z.tuple([
        z.string(),
        z.string(),
        z.unknown(),
        z.string().regex(/^sha512-[A-Za-z0-9+/]+=*$/),
      ]),
    ),
  })
  .passthrough();
const metadataSchema = z
  .object({
    name: z.string(),
    version: z.string(),
    license: z.unknown().optional(),
  })
  .passthrough();

async function command(
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
): Promise<string> {
  const child = Bun.spawn(args, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0)
    throw new Error(`Packaging command failed: ${args[0]}`);
  return output;
}

async function bytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`Asset download failed: ${response.status} ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

function nativeTarget(target: KokoroTarget): void {
  const valid =
    target === "macos-arm64"
      ? process.platform === "darwin" && process.arch === "arm64"
      : process.platform === "linux" && process.arch === "x64";
  if (!valid)
    throw new Error(`Packaging ${target} requires its native runner.`);
}

async function verifyBun(target: KokoroTarget, root: string): Promise<void> {
  const path = join(root, "kokoro-tts");
  const pin = sources.targets[target];
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.size !== pin.executableSize ||
    (info.mode & 0o111) === 0 ||
    (await digestFile(path)) !== pin.executableSha256
  )
    throw new Error("Packaged Bun prebuilt integrity failed.");
}

export async function preparePackage(
  target: KokoroTarget,
  directory: string,
): Promise<void> {
  nativeTarget(target);
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length !== 0)
    throw new Error("Package preparation requires an empty directory.");
  const pin = sources.targets[target];
  const archive = await bytes(pin.url);
  if (
    archive.length !== pin.size ||
    createHash("sha256").update(archive).digest("hex") !== pin.sha256
  ) {
    throw new Error("Official Bun asset does not match its immutable pin.");
  }
  const executable = unzipSync(archive)[pin.member];
  if (!executable) throw new Error("Official Bun executable is missing.");
  if (
    executable.length !== pin.executableSize ||
    createHash("sha256").update(executable).digest("hex") !==
      pin.executableSha256
  ) {
    throw new Error("Official Bun member does not match its executable pin.");
  }
  await writeFile(join(root, "kokoro-tts"), executable, { mode: 0o755 });
  await cp(join(runtimeSource, "package.json"), join(root, "package.json"));
  await cp(join(runtimeSource, "bun.lock"), join(root, "bun.lock"));
  await cp(join(runtimeSource, "bunfig.toml"), join(root, "bunfig.toml"));
  const version = await command([join(root, "kokoro-tts"), "--version"]);
  if (version.trim() !== sources.bunVersion)
    throw new Error("Pinned Bun version mismatch.");
}

export async function installDependencies(
  target: KokoroTarget,
  directory: string,
): Promise<void> {
  nativeTarget(target);
  const root = resolve(directory);
  // Package prebuilts are already in registry tarballs. No lifecycle/build/CUDA fallback.
  await verifyBun(target, root);
  await cp(join(runtimeSource, "bun.lock"), join(root, "bun.lock"));
  await command(
    [
      join(root, "kokoro-tts"),
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
    ],
    root,
    {
      PATH: dirname(process.execPath),
      HOME: process.env.HOME ?? root,
      ONNXRUNTIME_NODE_INSTALL_CUDA: "skip",
    },
  );
  if (
    (await digestFile(join(root, "bun.lock"))) !==
    (await digestFile(join(runtimeSource, "bun.lock")))
  ) {
    throw new Error("Runtime lock changed during dependency installation.");
  }
  await removeBinLinks(join(root, "node_modules"));
}

async function removeBinLinks(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.name === ".bin" && entry.isDirectory()) {
      for (const name of await readdir(path)) {
        const link = join(path, name);
        if (!(await lstat(link)).isSymbolicLink())
          throw new Error("Unexpected dependency bin entry.");
        await unlink(link);
      }
    } else if (entry.isDirectory()) await removeBinLinks(path);
  }
}

type LockedPackage = {
  root: string;
  name: string;
  version: string;
  integrity: string;
  license: unknown;
};
async function installedPackages(root: string): Promise<LockedPackage[]> {
  const lock = lockSchema.parse(
    Bun.JSONC.parse(await readFile(join(runtimeSource, "bun.lock"), "utf8")),
  );
  const result: LockedPackage[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (
        entry.name === ".bin" &&
        entry.isDirectory() &&
        (await readdir(join(directory, entry.name))).length === 0
      )
        continue;
      if (entry.name.startsWith("."))
        throw new Error(`Unexpected hidden dependency: ${entry.name}`);
      const path = join(directory, entry.name);
      if (!entry.isDirectory())
        throw new Error(`Unexpected dependency link/file: ${path}`);
      if (entry.name.startsWith("@")) {
        await visit(path);
        continue;
      }
      const metadata = metadataSchema.parse(
        JSON.parse(await readFile(join(path, "package.json"), "utf8")),
      );
      const packageName = basename(directory).startsWith("@")
        ? `${basename(directory)}/${entry.name}`
        : entry.name;
      if (metadata.name !== packageName)
        throw new Error(
          `Dependency directory does not match its package identity: ${path}`,
        );
      const identities = Object.values(lock.packages).filter(
        ([identity]) => identity === `${metadata.name}@${metadata.version}`,
      );
      const identity = identities[0];
      if (!identity || identities.some((other) => other[3] !== identity[3]))
        throw new Error(`Unlocked dependency: ${metadata.name}`);
      result.push({
        root: path,
        name: metadata.name,
        version: metadata.version,
        integrity: identity[3],
        license: metadata.license,
      });
      const nested = join(path, "node_modules");
      if (await Bun.file(join(nested, "package.json")).exists())
        throw new Error("Unexpected nested package root.");
      try {
        if ((await lstat(nested)).isDirectory()) await visit(nested);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          error.code !== "ENOENT"
        )
          throw error;
      }
    }
  };
  await visit(join(root, "node_modules"));
  return result;
}

/** Compare every installed package file with its SRI-verified published tarball. */
export async function verifyRegistryPackage(
  pkg: LockedPackage,
  archive: Uint8Array,
): Promise<void> {
  if (
    `sha512-${createHash("sha512").update(archive).digest("base64")}` !==
    pkg.integrity
  ) {
    throw new Error(`Registry package integrity failed: ${pkg.name}`);
  }
  const extractor = tarExtractor();
  const paths = new Set<string>();
  let archiveRoot: string | undefined;
  const completion = new Promise<void>((resolveCompletion, reject) => {
    extractor.once("finish", resolveCompletion);
    extractor.once("error", reject);
    extractor.on("entry", (header, stream, next) => {
      void (async () => {
        const normalized = header.name.replace(/\/$/, "");
        packagePath(normalized);
        const slash = normalized.indexOf("/");
        const root = slash === -1 ? normalized : normalized.slice(0, slash);
        archiveRoot ??= root;
        if (root !== archiveRoot)
          throw new Error(
            "Registry package must have exactly one archive root.",
          );
        if (header.type === "directory") {
          stream.resume();
          next();
          return;
        }
        if (header.type !== "file" || slash === -1)
          throw new Error(
            `Unexpected registry package entry: ${pkg.name}: ${header.type}: ${header.name}`,
          );
        const path = packagePath(normalized.slice(slash + 1));
        if (paths.has(path))
          throw new Error("Duplicate registry package entry.");
        paths.add(path);
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of stream) {
          const bytes = chunkBytes(chunk);
          hash.update(bytes);
          size += bytes.length;
        }
        const local = join(pkg.root, path);
        const info = await lstat(local);
        if (
          !info.isFile() ||
          info.size !== size ||
          Boolean(info.mode & 0o111) !== Boolean((header.mode ?? 0) & 0o111) ||
          (await digestFile(local)) !== hash.digest("hex")
        ) {
          throw new Error(
            `Installed prebuilt/package file differs from registry: ${pkg.name}/${path}`,
          );
        }
        next();
      })().catch(next);
    });
  });
  const decompressed = createGunzip();
  decompressed.once("error", (error) => extractor.destroy(error));
  Readable.from([archive]).pipe(decompressed).pipe(extractor);
  await completion;
  const localPaths = (await packageFiles(pkg.root)).filter(
    (file) => !file.path.startsWith("node_modules/"),
  );
  if (
    localPaths.length !== paths.size ||
    localPaths.some((file) => !paths.has(file.path))
  ) {
    throw new Error(`Unexpected installed dependency files: ${pkg.name}`);
  }
}

export async function verifyDependencies(
  target: KokoroTarget,
  directory: string,
): Promise<void> {
  nativeTarget(target);
  const packages = await installedPackages(resolve(directory));
  await verifyBun(target, resolve(directory));
  for (const pkg of packages) {
    const shortName = pkg.name.split("/").at(-1);
    await verifyRegistryPackage(
      pkg,
      await bytes(
        `https://registry.npmjs.org/${pkg.name}/-/${shortName}-${pkg.version}.tgz`,
      ),
    );
  }
  const nativeDirectory =
    target === "macos-arm64" ? "darwin/arm64" : "linux/x64";
  const nativeRoot = join(
    resolve(directory),
    "node_modules/onnxruntime-node/bin/napi-v3",
    nativeDirectory,
  );
  for (const file of [
    "onnxruntime_binding.node",
    target === "macos-arm64"
      ? "libonnxruntime.1.21.0.dylib"
      : "libonnxruntime.so.1.21.0",
  ]) {
    if (!(await lstat(join(nativeRoot, file))).isFile())
      throw new Error(`Missing required prebuilt: ${file}`);
  }
}

// The prebuilt Bun is the same build that LocalBase compiles with, so reuse the
// release notices for its statically linked native and Rust components.
async function copyBunNotices(destination: string): Promise<void> {
  const notices = resolve(import.meta.dir, "release-notices");
  const versioned = join(notices, `bun-${sources.bunVersion}.txt`);
  if (!(await lstat(versioned).catch(() => undefined))?.isFile())
    throw new Error(
      `Release notices do not cover the pinned Bun ${sources.bunVersion}.`,
    );
  await cp(join(notices, "native"), destination, { recursive: true });
  await verifyBunNotices(destination);
}

export async function packageRuntime(
  target: KokoroTarget,
  directory: string,
  output: string,
): Promise<KokoroArtifact> {
  nativeTarget(target);
  if (Bun.version !== sources.bunVersion)
    throw new Error(
      "Package sidecar must be emitted by the pinned Bun version.",
    );
  const root = resolve(directory);
  await verifyKokoroLicenses(join(runtimeSource, "licenses"));
  // Recheck at packaging, so a separate verification step cannot become stale.
  await verifyDependencies(target, root);
  const result = await Bun.build({
    entrypoints: [join(runtimeSource, "cli.ts")],
    target: "bun",
    outdir: root,
    external: [
      "kokoro-js",
      "@huggingface/transformers",
      "onnxruntime-node",
      "phonemizer",
    ],
    naming: "cli.js",
  });
  if (!result.success)
    throw new Error(`Kokoro sidecar build failed: ${result.logs.join("\n")}`);
  await cp(join(runtimeSource, "licenses"), join(root, "licenses"), {
    recursive: true,
  });
  await copyBunNotices(join(root, "licenses/bun"));
  await cp(join(runtimeSource, "sources.json"), join(root, "sources.json"));
  const packages = await installedPackages(root);
  await verifyDependencyLicenses(join(root, "licenses"), packages);
  await writeFile(
    join(root, "licenses/dependencies.json"),
    JSON.stringify(
      packages.map((pkg) => ({
        name: pkg.name,
        version: pkg.version,
        integrity: pkg.integrity,
        license: pkg.license,
        // Published packages and their license/notice files are delivered unchanged.
        files: relative(root, pkg.root),
      })),
      null,
      2,
    ),
  );
  const files = await packageFiles(root);
  for (const [voice, sha256] of [
    [
      "af_heart",
      "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
    ],
    [
      "af_bella",
      "f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b",
    ],
  ]) {
    const file = files.find(
      (entry) => entry.path === `node_modules/kokoro-js/voices/${voice}.bin`,
    );
    if (file?.size !== 522240 || file.sha256 !== sha256)
      throw new Error("Pinned voice integrity failed.");
  }
  await writeFile(
    join(root, "inventory.json"),
    `${JSON.stringify({ version: 1, target, files }, null, 2)}\n`,
  );
  const inventorySha256 = await digestFile(join(root, "inventory.json"));
  await verifyInventory(root, inventorySha256);
  await mkdir(resolve(output), { recursive: true });
  const archive = join(resolve(output), archiveName(target));
  await command(["tar", "-czf", archive, "-C", root, ...(await readdir(root))]);
  const artifact = kokoroArtifactSchema.parse({
    target,
    assetName: archiveName(target),
    expectedSizeBytes: (await lstat(archive)).size,
    sha256: await digestFile(archive),
    inventorySha256,
    format: "tar.gz",
    stripComponents: 0,
  });
  await writeFile(
    join(resolve(output), `${target}.json`),
    `${JSON.stringify(artifact, null, 2)}\n`,
  );
  return artifact;
}

async function verifyArchive(
  directory: string,
  artifact: KokoroArtifact,
): Promise<string> {
  const path = join(resolve(directory), artifact.assetName);
  if (
    (await lstat(path)).size !== artifact.expectedSizeBytes ||
    (await digestFile(path)) !== artifact.sha256
  ) {
    throw new Error("Kokoro archive does not match its release manifest.");
  }
  return path;
}

export async function qualifyPackage(
  target: KokoroTarget,
  directory: string,
): Promise<void> {
  nativeTarget(target);
  const artifact = kokoroArtifactSchema.parse(
    JSON.parse(
      await readFile(join(resolve(directory), `${target}.json`), "utf8"),
    ),
  );
  if (artifact.target !== target)
    throw new Error("Qualification target mismatch.");
  const archive = await verifyArchive(directory, artifact);
  const paths = new Set<string>();
  for (const entry of await readSdArchiveEntries(
    "linux-x64",
    await Bun.file(archive).bytes(),
  )) {
    const path = packagePath(entry.name.replace(/\/$/, ""));
    if (
      paths.has(path) ||
      (entry.type !== "file" && entry.type !== "directory")
    ) {
      throw new Error(
        "Kokoro archive contains duplicate paths, links or special files.",
      );
    }
    paths.add(path);
  }
  const temporary = await mkdtemp(
    join(process.env.RUNNER_TEMP ?? "/tmp", "kokoro-relocated-"),
  );
  try {
    const root = join(temporary, "package");
    const privateDirectory = join(temporary, "private");
    await mkdir(root, { mode: 0o700 });
    await mkdir(privateDirectory, { mode: 0o700 });
    await mkdir(join(privateDirectory, "empty-path"));
    await command(["tar", "-xzf", archive, "-C", root]);
    await verifyInventory(root, artifact.inventorySha256);
    const invocation = await kokoroInvocation({
      packageDirectory: root,
      inventorySha256: artifact.inventorySha256,
      arguments: ["smoke"],
      privateDirectory,
    });
    // Runner-only OS sandbox proves the relocated executable cannot use networking.
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined)
      throw new Error("Offline qualification requires a Unix runner.");
    const offline =
      target === "macos-arm64"
        ? [
            "/usr/bin/sandbox-exec",
            "-p",
            "(version 1)(allow default)(deny network*)",
          ]
        : [
            "/usr/bin/sudo",
            "/usr/bin/unshare",
            "--net",
            `--setgid=${gid}`,
            `--setuid=${uid}`,
            "--",
            "/usr/bin/env",
            "-i",
            ...Object.entries(invocation.env).map(
              ([key, value]) => `${key}=${value}`,
            ),
          ];
    const smoke = Bun.spawn([...offline, ...invocation.command], {
      cwd: invocation.cwd,
      env: invocation.env,
      stdout: "inherit",
      stderr: "pipe",
    });
    const diagnostics = await new Response(smoke.stderr).text();
    process.stderr.write(diagnostics);
    // Exit status alone cannot prove the entrypoint ran; require its marker.
    if (
      (await smoke.exited) !== 0 ||
      !diagnostics.includes("Kokoro package smoke completed.")
    ) {
      throw new Error("Relocated Kokoro package smoke did not complete.");
    }
    // Bind the successful relocated smoke to the archive later staged for release.
    await writeFile(
      join(resolve(directory), `${target}.qualified`),
      artifact.sha256,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function stageRelease(
  directory: string,
  tagInput: unknown,
): Promise<void> {
  const tag = kokoroTagSchema.parse(tagInput);
  const root = resolve(directory);
  const entries: [KokoroTarget, KokoroArtifact][] = [];
  for (const target of kokoroTargetSchema.options) {
    const artifact = kokoroArtifactSchema.parse(
      JSON.parse(await readFile(join(root, `${target}.json`), "utf8")),
    );
    if (artifact.target !== target) throw new Error("Staging target mismatch.");
    await verifyArchive(root, artifact);
    if (
      (await readFile(join(root, `${target}.qualified`), "utf8")) !==
      artifact.sha256
    )
      throw new Error("Archive was not qualified.");
    entries.push([target, artifact]);
  }
  const manifest = kokoroReleaseManifestSchema.parse({
    version: 1,
    tag,
    runtimes: Object.fromEntries(entries),
  });
  await writeFile(
    join(root, "kokoro-runtime-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(
    join(root, "checksums.txt"),
    `${entries.map(([, entry]) => `${entry.sha256}  ${entry.assetName}`).join("\n")}\n`,
  );
}

function githubHeaders(): HeadersInit {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function assertUnpublished(
  repositoryInput: unknown,
  tagInput: unknown,
): Promise<void> {
  const repository = repositorySchema.parse(repositoryInput);
  const tag = kokoroTagSchema.parse(tagInput);
  for (const path of [`releases/tags/${tag}`, `git/ref/tags/${tag}`]) {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/${path}`,
      { headers: githubHeaders() },
    );
    if (response.status === 404) continue;
    if (!response.ok)
      throw new Error(`Immutable release check failed: ${response.status}`);
    throw new Error(
      `Kokoro tag ${tag} already exists; republishing is prohibited.`,
    );
  }
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

const receiptEntrySchema = z
  .object({ url: z.string().url(), artifact: kokoroArtifactSchema })
  .strict();

export const kokoroReleaseReceiptSchema = z
  .object({
    version: z.literal(1),
    repository: repositorySchema,
    tag: kokoroTagSchema,
    releaseId: z.number().int().positive(),
    runtimes: z
      .object({
        "macos-arm64": receiptEntrySchema,
        "linux-x64": receiptEntrySchema,
      })
      .strict(),
  })
  .strict();
export type KokoroReleaseReceipt = z.infer<typeof kokoroReleaseReceiptSchema>;

const publishedAssetNames = [
  "checksums.txt",
  "kokoro-runtime-manifest.json",
  ...kokoroTargetSchema.options.map(archiveName),
].sort();

/**
 * Verifies a published immutable Kokoro release end to end: canonical asset
 * set and URLs, GitHub digests, checksums.txt and the release manifest all
 * agree, then returns a receipt that pins both archives.
 */
export async function verifyPublished(
  repositoryInput: unknown,
  tagInput: unknown,
  fetcher: Fetcher = fetch,
): Promise<KokoroReleaseReceipt> {
  const repository = repositorySchema.parse(repositoryInput);
  const tag = kokoroTagSchema.parse(tagInput);
  const response = await fetcher(
    `https://api.github.com/repos/${repository}/releases/tags/${tag}`,
    { headers: githubHeaders() },
  );
  if (!response.ok)
    throw new Error(`Published release lookup failed: ${response.status}`);
  const release = z
    .object({
      id: z.number().int().positive(),
      tag_name: z.literal(tag),
      draft: z.literal(false),
      prerelease: z.literal(false),
      assets: z.array(
        z
          .object({
            name: z.string(),
            size: z.number().int().positive(),
            digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
            browser_download_url: z.string().url(),
          })
          .passthrough(),
      ),
    })
    .passthrough()
    .parse(await response.json());
  const names = release.assets.map((asset) => asset.name).sort();
  if (
    names.length !== publishedAssetNames.length ||
    names.some((name, index) => name !== publishedAssetNames[index])
  )
    throw new Error("Unexpected published Kokoro asset set.");
  const assets = new Map<string, Uint8Array>();
  const urls = new Map<string, string>();
  for (const asset of release.assets) {
    if (
      asset.browser_download_url !==
      expectedDownloadUrl(repository, tag, asset.name)
    )
      throw new Error("Noncanonical published asset URL.");
    const download = await fetcher(asset.browser_download_url, {
      headers: githubHeaders(),
    });
    if (!download.ok)
      throw new Error(`Published asset download failed: ${asset.name}`);
    const content = new Uint8Array(await download.arrayBuffer());
    if (
      content.length !== asset.size ||
      `sha256:${createHash("sha256").update(content).digest("hex")}` !==
        asset.digest
    ) {
      throw new Error(`Published asset integrity failed: ${asset.name}`);
    }
    assets.set(asset.name, content);
    urls.set(asset.name, asset.browser_download_url);
  }
  const manifest = kokoroReleaseManifestSchema.parse(
    JSON.parse(
      new TextDecoder().decode(assets.get("kokoro-runtime-manifest.json")),
    ),
  );
  if (manifest.tag !== tag) throw new Error("Published manifest tag mismatch.");
  const checksums = parseChecksumFile(
    new TextDecoder().decode(assets.get("checksums.txt")),
  );
  if (checksums.size !== kokoroTargetSchema.options.length)
    throw new Error("Noncanonical published checksums.");
  const runtimes: Record<string, { url: string; artifact: KokoroArtifact }> =
    {};
  for (const target of kokoroTargetSchema.options) {
    const pin = manifest.runtimes[target];
    const content = assets.get(pin.assetName);
    if (
      !content ||
      content.length !== pin.expectedSizeBytes ||
      createHash("sha256").update(content).digest("hex") !== pin.sha256 ||
      checksums.get(pin.assetName) !== pin.sha256
    ) {
      throw new Error("Published archive does not match immutable manifest.");
    }
    runtimes[target] = { url: urls.get(pin.assetName)!, artifact: pin };
  }
  return kokoroReleaseReceiptSchema.parse({
    version: 1,
    repository,
    tag,
    releaseId: release.id,
    runtimes,
  });
}

const manifestTargets = {
  "macos-arm64": { platform: "darwin", architecture: "arm64" },
  "linux-x64": { platform: "linux", architecture: "x64" },
} as const satisfies Record<KokoroTarget, object>;

type RuntimeManifest = ReturnType<typeof parseManagedRuntimeManifest>;

function manifestRuntimes(manifest: RuntimeManifest, target: KokoroTarget) {
  const expected = manifestTargets[target];
  const entry = manifest.targets.find(
    (candidate) =>
      candidate.platform === expected.platform &&
      candidate.architecture === expected.architecture,
  );
  if (!entry || entry.tier !== "managed")
    throw new Error(`Managed manifest target ${target} is missing.`);
  return entry.runtimes;
}

function kokoroManifestEntry(
  receipt: KokoroReleaseReceipt,
  target: KokoroTarget,
) {
  const { url, artifact } = receipt.runtimes[target];
  return {
    tag: receipt.tag,
    assetName: artifact.assetName,
    url,
    expectedSizeBytes: artifact.expectedSizeBytes,
    sha256: artifact.sha256,
    format: artifact.format,
    stripComponents: artifact.stripComponents,
    inventorySha256: artifact.inventorySha256,
  };
}

/** Replaces only the kokoro-tts pins, clearing the pending-publication marker. */
export function updateKokoroManifest(
  manifestInput: unknown,
  receiptInput: unknown,
): RuntimeManifest {
  const updated = structuredClone(parseManagedRuntimeManifest(manifestInput));
  const receipt = kokoroReleaseReceiptSchema.parse(receiptInput);
  for (const target of kokoroTargetSchema.options) {
    manifestRuntimes(updated, target)["kokoro-tts"] = kokoroManifestEntry(
      receipt,
      target,
    );
  }
  return parseManagedRuntimeManifest(updated);
}

export function kokoroManifestMatches(
  manifestInput: unknown,
  receiptInput: unknown,
): boolean {
  const manifest = parseManagedRuntimeManifest(manifestInput);
  const receipt = kokoroReleaseReceiptSchema.parse(receiptInput);
  return kokoroTargetSchema.options.every(
    (target) =>
      JSON.stringify(manifestRuntimes(manifest, target)["kokoro-tts"]) ===
      JSON.stringify(kokoroManifestEntry(receipt, target)),
  );
}

async function readJsonFile(path: unknown): Promise<unknown> {
  return JSON.parse(await readFile(z.string().min(1).parse(path), "utf8"));
}

async function main(): Promise<void> {
  const [operation, ...args] = Bun.argv.slice(2);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || !value || options.has(key))
      throw new Error("Expected unique CLI option/value pairs.");
    options.set(key, value);
  }
  if (operation === "validate-tag") {
    const tag = kokoroTagSchema.parse(options.get("--tag"));
    const output = options.get("--github-output");
    if (output)
      await writeFile(output, `tag=${tag}\nbranch=tim/${tag}-manifest\n`, {
        flag: "a",
      });
    return;
  }
  if (operation === "update-manifest") {
    const path = z.string().min(1).parse(options.get("--manifest"));
    const updated = updateKokoroManifest(
      await readJsonFile(path),
      await readJsonFile(options.get("--receipt")),
    );
    await writeFile(path, `${JSON.stringify(updated, null, 2)}\n`);
    return;
  }
  if (operation === "verify-manifest") {
    if (
      !kokoroManifestMatches(
        await readJsonFile(options.get("--manifest")),
        await readJsonFile(options.get("--receipt")),
      )
    )
      throw new Error(
        "Managed kokoro-tts manifest entries do not match the release receipt.",
      );
    return;
  }
  if (operation === "assert-unpublished") {
    await assertUnpublished(options.get("--repository"), options.get("--tag"));
    return;
  }
  if (operation === "verify-published") {
    const receipt = await verifyPublished(
      options.get("--repository"),
      options.get("--tag"),
    );
    await writeFile(
      z.string().min(1).parse(options.get("--output")),
      `${JSON.stringify(receipt, null, 2)}\n`,
    );
    return;
  }
  const directory = z.string().min(1).parse(options.get("--directory"));
  if (operation === "stage") {
    await stageRelease(directory, options.get("--tag"));
    return;
  }
  const target = kokoroTargetSchema.parse(options.get("--target"));
  if (operation === "prepare") await preparePackage(target, directory);
  else if (operation === "install")
    await installDependencies(target, directory);
  else if (operation === "verify-dependencies")
    await verifyDependencies(target, directory);
  else if (operation === "package")
    await packageRuntime(
      target,
      directory,
      z.string().min(1).parse(options.get("--output")),
    );
  else if (operation === "qualify") await qualifyPackage(target, directory);
  else throw new Error("Unknown Kokoro packaging operation.");
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
