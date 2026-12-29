// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A backup: a root's settings in one private file.
 *
 * A backup holds secrets, and restoring one decides who can sign in and which programs run as you. So
 * the file is private, nothing here reaches a network, and restore treats everything in a file as input
 * from someone else, its manifest included.
 */
import { compareBytes } from "../shared/order.ts"
import { Effect } from "effect"
import * as fs from "node:fs"
import { basename, dirname, join, posix, resolve } from "node:path"
import * as backends from "../backends/backends.ts"
import * as catalog from "../catalog/catalog.ts"
import type { Root } from "../root/root.ts"
import { shellQuote, writableByOthers } from "../root/secure.ts"
import { readOwnedRegular } from "../safefile/safefile.ts"
import * as Store from "../store/store.ts"
import { isBusy, isUnfinishedWrite, retryBusy } from "./db.ts"
import { BackupError, failure, messageOf } from "./errors.ts"
import { type Cost, encrypting, openArchive, type Password } from "./encryption.ts"
import { describeBindings } from "./issuers.ts"
import {
  BEFORE_PREFIX,
  backendProblem,
  CHANGED_KEY_LINE,
  defaultDir,
  describe,
  HELD_KEY_LINE,
  holdable,
  INCLUDED_DIRS,
  INCLUDED_FILES,
  inside,
  isDir,
  jsonFilesIn,
  lstat,
  MANIFEST_ENTRY,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_TOTAL_BYTES,
  newTemporary,
  NOT_INCLUDED_TOP,
  REVOKED_LINE,
  SIGN_OUT_LINE,
  sizeOf,
  stampOf,
  sweep,
  sys,
  WORKING_NAME
} from "./layout.ts"
import { EXTENSION, FORMAT, type File, type Manifest, marshalManifest, type NotIncluded } from "./manifest.ts"
import { chmodFile, linkFile, type Options as TestOptions, syncDirSync } from "./options.ts"
import { extract } from "./restoreUnpack.ts"
import { validate } from "./restoreValidate.ts"
import {
  busyMessage,
  copyDatabase,
  databaseVersion,
  ownedByMe,
  readableDatabase,
  readRoot,
  readSecrets,
  ROWS_LEFT_OUT,
  selectedModels,
  unfinishedWriteMessage,
  writePrivate
} from "./secrets.ts"
import { vaultOf } from "../secrets/vault.ts"
import { END, entryPadding, GzipWriter, headerBlocks, type Transform, TYPE_REG } from "./tar.ts"
import { rfc3339 } from "../shared/time.ts"

export * from "./layout.ts"
export { EXTENSION, FORMAT } from "./manifest.ts"

export interface Options {
  readonly root: Root
  /** "" is the default place */
  readonly output?: string
  readonly excludeSecrets?: boolean
  /** Encrypts the whole backup. Without it, a backup is readable by anyone who has the file. */
  readonly password?: Password
  /** The options that gave the password, for a command to run again. */
  readonly passwordOption?: string
  /** (tests) a cheaper key */
  readonly cost?: Cost
  readonly dryRun?: boolean
  readonly version?: string
  readonly now?: Date
  /** (tests) the waits a busy database gets, and the other points a test reaches into */
  readonly opts?: TestOptions
}

/** What happened. warning always goes to the person. */
export interface Result {
  readonly output: string
  bytes: number
  readonly dryRun: boolean
  readonly encrypted: boolean
  readonly warning: string
  cautions: Array<string>
  readonly manifest: Manifest
}

/** Said every time a backup is made. */
export const warning = (m: Manifest, encrypted = false): string => {
  if (encrypted) {
    const secrets =
      m.secretNames.length > 0 ? "Your secrets are in it: " + m.secretNames.join(", ") + "." : "It holds no secrets."
    return (
      "This backup is encrypted with your password. " +
      secrets +
      "\nWithout the password nobody can open it, and a forgotten one can't be recovered. Keep it somewhere else."
    )
  }
  return m.secretNames.length > 0
    ? "This file contains your secrets and is not encrypted: " +
        m.secretNames.join(", ") +
        ".\n" +
        "Anyone who can read it can use them. Keep it like a password; LocalBase never uploads it."
    : "This file leaves out your secrets and is not encrypted. It is not anonymised: it still holds\n" +
        "users' email addresses, API key hashes, voice recordings and usage totals."
}

/**
 * What the gateway reads past, by path, with why. A real root can hold a broken entry for years, since the
 * gateway only reports it. A backup leaves it out and says so.
 */
const ignoredByTheGateway = (rootDir: string) =>
  Effect.gen(function* () {
    const out = new Map<string, string>()
    const cat = yield* catalog.load(join(rootDir, "catalog.d"))
    for (const d of cat.diagnostics) {
      if (d.tier === "user" && d.path !== "") out.set("catalog.d/" + basename(d.path), d.message)
    }
    const builtin = backends.loadSync("")
    for (const file of jsonFilesIn(backends.dir(rootDir))) {
      const p = backendProblem(file, builtin)
      if (p instanceof BackupError) out.set("backends.d/" + basename(file), p.message)
    }
    return out
  })

export const survey = (rootDir: string) =>
  Effect.gen(function* () {
    const entries = yield* sys(rootDir, () => fs.readdirSync(rootDir, { withFileTypes: true }))
    const files: Array<string> = []
    const left: Array<NotIncluded> = []
    const unknown = (rel: string, p: string) =>
      left.push({
        what: rel,
        why: "Not something this version knows, so it is not copied",
        bytes: sizeOf(p),
        unknown: true
      })
    const ignored = yield* ignoredByTheGateway(rootDir)
    // listed sorts one file of a directory a backup holds from: the same rule restore uses.
    const listed = (rel: string, p: string, entry: fs.Dirent) => {
      if (entry.name.endsWith(".tmp"))
        left.push({ what: rel, why: "A temporary file", bytes: sizeOf(p), unknown: false })
      else if (!holdable(rel)) unknown(rel, p)
      else if (entry.isSymbolicLink())
        files.push(rel) // It stays on the list, so that reading it refuses, and says so.
      else if ((ignored.get(rel) ?? "") !== "") {
        left.push({
          what: rel,
          why: "LocalBase ignores it, and a restore would refuse it: " + (ignored.get(rel) ?? ""),
          bytes: sizeOf(p),
          unknown: false
        })
      } else files.push(rel)
    }
    for (const e of entries) {
      const name = e.name
      const p = join(rootDir, name)
      if (name === "credentials" || INCLUDED_DIRS.includes(name)) {
        const inner = yield* sys(p, () => fs.readdirSync(p, { withFileTypes: true }))
        for (const c of inner) listed(name + "/" + c.name, join(p, c.name), c)
      } else if (INCLUDED_FILES.includes(name)) {
        files.push(name)
      } else if (name.startsWith(BEFORE_PREFIX)) {
        left.push({
          what: name,
          why: "Old files from an earlier restore. They hold secrets, and a backup must not carry them on",
          bytes: sizeOf(p),
          unknown: false
        })
      } else {
        const why = NOT_INCLUDED_TOP[name]
        if (why === undefined) {
          unknown(name, p)
          continue
        }
        left.push({ what: e.isDirectory() ? name + "/" : name, why, bytes: sizeOf(p), unknown: false })
      }
    }
    files.sort(compareBytes)
    left.sort((a, b) => compareBytes(a.what, b.what))
    return { files, left }
  })

const writable = (dir: string): boolean => {
  try {
    fs.accessSync(dir, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Says where a backup goes, and refuses what would make it less than private. */
const destination = (o: Options, now: Date) =>
  Effect.gen(function* () {
    const name = "local-base-" + stampOf(now) + EXTENSION
    const output = o.output ?? ""
    if (output === "") {
      const dir = defaultDir(o.root.dir)
      const info = lstat(dir)
      if (info === undefined) {
        const missing = yield* sys(dir, () => {
          fs.lstatSync(dir)
        }).pipe(Effect.flip)
        if (missing.code !== "ENOENT") return yield* missing
        if (o.dryRun !== true) {
          yield* sys(dir, () => {
            fs.mkdirSync(dir, 0o700)
            fs.chmodSync(dir, 0o700)
          })
        }
      } else if (!info.isDirectory()) {
        return yield* failure(`${dir} is not a directory`)
      } else if (!ownedByMe(info)) {
        return yield* failure(`another user owns ${dir}`)
      } else if ((info.mode & 0o077) !== 0) {
        return yield* failure(
          `other users can reach ${dir}, and a backup holds secrets. Run: chmod 700 '${dir}', or choose a place with --output`
        )
      }
      return { out: join(dir, name), cautions: [] as Array<string> }
    }
    let out = resolve(output)
    if (!out.endsWith(EXTENSION) && isDir(out)) out = join(out, name)
    if (lstat(out) !== undefined) return yield* failure(`${out} already exists, and a backup never overwrites a file`)
    const dir = yield* sys(dirname(out), () => fs.realpathSync(dirname(out)))
    out = join(dir, basename(out))
    if (inside(out, o.root.dir)) {
      return yield* failure(`${out} is inside the root, where the next backup and uninstall would reach it`)
    }
    const info = yield* sys(dir, () => fs.lstatSync(dir))
    if (writableByOthers(info)) {
      return yield* failure(
        `other users can change ${dir}, and a backup holds secrets. Choose another place, or run: chmod go-w '${dir}'`
      )
    }
    const cautions: Array<string> = []
    if ((info.mode & 0o055) !== 0) cautions.push("Other users can list " + dir + ". The file itself is private to you.")
    return { out, cautions }
  })

/** Writes the archive: the manifest first, then each file under files/. */
const writeArchive = (archive: string, content: string, m: Manifest, through?: Transform) =>
  Effect.gen(function* () {
    const manifest = new TextEncoder().encode(marshalManifest(m))
    if (manifest.length > MAX_MANIFEST_BYTES) return yield* failure("the manifest is larger than a restore accepts")
    const fd = yield* sys(archive, () => {
      const fd = fs.openSync(archive, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
      fs.fchmodSync(fd, 0o600)
      return fd
    })
    yield* Effect.ensuring(
      writeEntries(fd, content, m, manifest, through),
      Effect.sync(() => fs.closeSync(fd))
    )
  })

/** An error of the writer or of the files it reads. */
const asFailure = (e: unknown): BackupError => failure(messageOf(e), e)

/** Writes the gzip'd tar to fd, encrypted if it goes through that. Should anything fail, the compressor is let go, and the caller removes the file. */
const writeEntries = (fd: number, content: string, m: Manifest, manifest: Uint8Array, through?: Transform) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new GzipWriter(fd, through)),
    (gz) =>
      Effect.gen(function* () {
        const mtime = Math.floor(Date.parse(m.createdAt) / 1000) || 0
        const write = (b: Uint8Array) => Effect.tryPromise({ try: () => gz.write(b), catch: asFailure })
        const head = (name: string, size: number) =>
          write(headerBlocks({ name, typeflag: TYPE_REG, mode: 0o600, size, mtime }))
        yield* head(MANIFEST_ENTRY, manifest.length)
        yield* write(manifest)
        yield* write(entryPadding(manifest.length))
        const buf = new Uint8Array(1 << 16)
        for (const f of m.files) {
          yield* head(posix.join("files", f.path), f.size)
          yield* Effect.acquireUseRelease(
            Effect.try({
              try: () => fs.openSync(join(content, ...f.path.split("/")), fs.constants.O_RDONLY),
              catch: asFailure
            }),
            (in_) =>
              Effect.gen(function* () {
                let left = f.size
                while (left > 0) {
                  const n = yield* Effect.try({
                    try: () => fs.readSync(in_, buf, 0, Math.min(buf.length, left), null),
                    catch: asFailure
                  })
                  if (n === 0) return yield* failure(`${f.path} changed while it was written`)
                  yield* write(buf.slice(0, n))
                  left -= n
                }
              }),
            (in_) => Effect.sync(() => fs.closeSync(in_))
          )
          yield* write(entryPadding(f.size))
        }
        yield* write(END)
        yield* Effect.tryPromise({ try: () => gz.end(), catch: asFailure })
        yield* Effect.try({ try: () => fs.fsyncSync(fd), catch: asFailure })
      }),
    (gz, exit) => (exit._tag === "Success" ? Effect.void : Effect.sync(() => gz.destroy()))
  )

/**
 * Puts a finished backup at its name, and never over another file. A link fails if the name is taken; a
 * filesystem without links gets an exclusive copy instead.
 */
export const placeFile = (archive: string, out: string, o: TestOptions): Effect.Effect<void, BackupError> =>
  Effect.suspend(() => {
    let linkError: unknown
    try {
      linkFile(o, archive, out)
    } catch (e) {
      linkError = e
    }
    if (linkError === undefined) return syncPlaced(out, o)
    if (typeof linkError === "object" && linkError !== null && "code" in linkError && linkError.code === "EEXIST") {
      return Effect.fail(failure(`${out} already exists, and a backup never overwrites a file`))
    }
    let in_: number
    let fd: number
    try {
      in_ = fs.openSync(archive, fs.constants.O_RDONLY)
    } catch (e) {
      return Effect.fail(failure(messageOf(e), e))
    }
    try {
      try {
        fd = fs.openSync(out, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
      } catch (e) {
        return Effect.fail(failure(messageOf(e), e))
      }
      // The chmod is what makes it 0600 under a umask that takes away the owner's write bit. If it fails,
      // nothing was copied, and an empty file mustn't be left to look like a backup.
      try {
        chmodFile(o, fd, 0o600)
        const buf = new Uint8Array(1 << 16)
        for (;;) {
          const n = fs.readSync(in_, buf, 0, buf.length, null)
          if (n === 0) break
          for (let off = 0; off < n;) off += fs.writeSync(fd, buf, off, n - off)
        }
        fs.fsyncSync(fd)
      } catch (e) {
        fs.closeSync(fd)
        fs.rmSync(out, { force: true })
        return Effect.fail(failure(messageOf(e), e))
      }
      try {
        fs.closeSync(fd)
      } catch (e) {
        return Effect.fail(failure(messageOf(e), e))
      }
    } finally {
      fs.closeSync(in_)
    }
    return syncPlaced(out, o)
  })

/**
 * Makes a placed backup's name last through a power cut before the command says it was written. If that
 * fails, it isn't reported as written, so it isn't left at the name either.
 */
const syncPlaced = (out: string, o: TestOptions): Effect.Effect<void, BackupError> =>
  Effect.suspend(() => {
    const err = syncDirSync(o, dirname(out))
    if (err === undefined) return Effect.void
    fs.rmSync(out, { force: true })
    return Effect.fail(err)
  })

/** Writes a backup, or with dryRun says what it would hold. */
export const create = (o: Options) =>
  createBackup(o).pipe(
    Effect.catchIf(
      (e) => isBusy(e),
      (e) => {
        let retry = "local-base --root " + shellQuote(o.root.dir) + " backup"
        if (o.dryRun === true) retry += " --dry-run"
        if (o.password !== undefined) retry += o.passwordOption ?? ""
        else retry += o.excludeSecrets === true ? " --exclude-secrets" : " --unencrypted-secrets"
        if ((o.output ?? "") !== "") retry += " --output " + shellQuote(o.output ?? "")
        return Effect.fail(failure(busyMessage(o.root.dir, retry, e), e))
      }
    )
  )

const createBackup = (o: Options) =>
  Effect.scoped(
    Effect.gen(function* () {
      const opts = o.opts ?? {}
      const now = o.now ?? new Date()
      const exclude = o.excludeSecrets === true
      const dbFile = o.root.db
      if (lstat(dbFile) === undefined) {
        const e = yield* Effect.flip(sys(dbFile, () => fs.lstatSync(dbFile)))
        return yield* failure(`${o.root.dir} has no database to back up: ${e.message}`, e)
      }
      const reading = yield* Effect.acquireRelease(readRoot(dbFile, opts), (r) => Effect.sync(r.done))
      const dbPath = reading.read
      // Any other failure here shows at the step that needs the data, with that step's name.
      const check = yield* Effect.result(retryBusy(readableDatabase(dbPath, opts), opts))
      if (check._tag === "Failure") {
        if (isUnfinishedWrite(check.failure)) return yield* failure(unfinishedWriteMessage(o.root.dir))
        if (check.failure instanceof Store.StoreError && !isBusy(check.failure)) {
          return yield* failure(`${o.root.dir} can't be backed up: ${check.failure.message}`, check.failure)
        }
      }
      const { files, left } = yield* survey(o.root.dir)
      const vault = vaultOf(o.root.dir)
      const facts = yield* retryBusy(
        Effect.gen(function* () {
          const secrets = yield* readSecrets(o.root.dir, dbPath, exclude, opts, vault)
          const models = yield* selectedModels(dbPath, opts)
          const schema = yield* databaseVersion(dbPath, opts)
          return { secrets, models, schema }
        }),
        opts
      )
      const { secrets } = facts
      const notIncluded: Array<NotIncluded> = [...left]
      for (const rel of files) {
        if (secrets.dropped.has(rel)) {
          notIncluded.push({
            what: rel,
            why: exclude
              ? "It holds a secret, and this backup leaves secrets out"
              : "Its secrets can't be decrypted, because their key isn't here",
            bytes: 0,
            unknown: false
          })
        }
      }
      const m: Manifest = {
        format: FORMAT,
        createdAt: rfc3339(now),
        version: o.version ?? "",
        schema: facts.schema,
        secrets: exclude ? "excluded" : "included",
        secretNames: secrets.names,
        secretsRemoved: secrets.removed,
        files: [],
        notIncluded,
        rowsLeftOut: ROWS_LEFT_OUT,
        modelsToInstall: facts.models,
        issuers: [],
        unbound: { Emails: 0, Domains: 0, Invitations: 0 },
        restoreRules: [SIGN_OUT_LINE, HELD_KEY_LINE, REVOKED_LINE, CHANGED_KEY_LINE]
      }
      const { out, cautions } = yield* destination(o, now)
      if (secrets.unreadable.length > 0) {
        cautions.push(
          `This backup leaves out secrets that can't be decrypted: ${secrets.unreadable.join(", ")}. Run \`local-base doctor\` to see why.`
        )
      }
      const res: Result = {
        output: out,
        bytes: 0,
        dryRun: o.dryRun === true,
        encrypted: o.password !== undefined,
        warning: warning(m, o.password !== undefined),
        cautions,
        manifest: m
      }

      // A dry run does all of this too, so that its answer can be believed, and keeps nothing.
      const { password } = o
      const home = dirname(o.root.dir)
      const working = (place: string) =>
        Effect.acquireRelease(newTemporary(place, "backup"), (s) =>
          Effect.sync(() => fs.rmSync(s, { recursive: true, force: true }))
        )
      // The working files aren't encrypted. So they stay beside the root, and only the finished file reaches a
      // USB stick or a folder that something copies elsewhere.
      const beside = o.dryRun === true || writable(home) ? home : dirname(out)
      if (password !== undefined && beside !== home) {
        cautions.push(
          `${home} can't be written, so the working files, which aren't encrypted, were in ${beside} for a moment.`
        )
      }
      cautions.push(...sweep(beside, home, ...(o.dryRun === true ? [] : [dirname(out)])))
      const stage = yield* working(beside)
      const content = join(stage, "content")
      yield* sys(content, () => fs.mkdirSync(content, 0o700))
      let total = 0
      const described: Array<File> = []
      for (const rel of files) {
        if (secrets.dropped.has(rel)) continue
        const to = join(content, ...rel.split("/"))
        yield* sys(dirname(to), () => fs.mkdirSync(dirname(to), { recursive: true, mode: 0o700 }))
        if (rel === "local-base.db") {
          yield* copyDatabase(dbPath, to, stage, exclude, opts, vault)
        } else {
          const body = secrets.reduced.get(rel) ?? (yield* readOwnedRegular(join(o.root.dir, ...rel.split("/"))))
          yield* writePrivate(to, body)
        }
        const f = yield* describe(to, rel)
        if (f.size > MAX_FILE_BYTES) return yield* failure(`${rel} is ${f.size} bytes, more than a restore accepts`)
        total += f.size
        if (total > MAX_TOTAL_BYTES) {
          return yield* failure(`the backup would hold more than a restore accepts (${MAX_TOTAL_BYTES} bytes)`)
        }
        described.push(f)
      }
      m.files = described
      if (m.files.length > MAX_ENTRIES) {
        return yield* failure(`the backup would hold ${m.files.length} files, more than a restore accepts`)
      }
      const bindings = yield* describeBindings(content, opts)
      m.issuers = bindings.issuers
      m.unbound = bindings.unbound
      const archive = join(
        o.dryRun === true || beside === dirname(out) ? stage : yield* working(dirname(out)),
        WORKING_NAME
      )
      yield* writeArchive(archive, content, m, password && (yield* encrypting(password, o.cost)))
      // The real defence against backup and restore disagreeing: a file its own restore would refuse is
      // never kept, or reported as a backup.
      yield* selfCheck(archive, stage, password).pipe(
        Effect.mapError((e) => failure(`This backup would not restore, so it was not kept: ${messageOf(e)}`, e))
      )
      res.bytes = (yield* sys(archive, () => fs.statSync(archive))).size
      if (o.dryRun === true) return res
      yield* placeFile(archive, out, {})
      return res
    })
  )

/**
 * Reads a finished backup the way a restore does, into a directory that goes with the stage, with every check
 * a restore makes before it changes anything.
 */
const selfCheck = (archive: string, stage: string, password?: Password) =>
  Effect.gen(function* () {
    const dir = join(stage, "selfcheck")
    yield* sys(dir, () => fs.mkdirSync(dir, 0o700))
    const fd = yield* Effect.acquireRelease(
      sys(archive, () => fs.openSync(archive, fs.constants.O_RDONLY)),
      (fd) => Effect.sync(() => fs.closeSync(fd))
    )
    const opened = yield* openArchive(fd, {
      ask: () => Effect.succeed(password),
      tries: 1,
      expected: password !== undefined
    })
    const m = yield* extract(opened.archive, dir)
    yield* validate(dir, join(stage, "would-be-root"), m, { newRoot: true, hasData: false, opts: {} }, [])
  }).pipe(Effect.scoped)

export { BackupError, Refused } from "./errors.ts"
export { cautionAboutPorts, stage, Staged } from "./restore.ts"
export { type Done, undoRestore as undo } from "./journal.ts"
export { unfinishedWrite } from "./secrets.ts"
export {
  AGAINST_DIFFERS,
  AGAINST_GONE,
  AGAINST_NEW,
  AGAINST_UNREADABLE,
  type Line,
  lineText,
  type SignIn
} from "./signin.ts"
export { type OwnSetting, ownSettingText } from "./ownSettings.ts"
export type { Grant } from "./grants.ts"
export type { KeyChange, KeyCounts, ModelSource, Program, Report, Setting } from "./report.ts"
export type { CatalogEntry, DownloadCredential, FileSource } from "./reports.ts"
export { type PutBack } from "../secrets/putback.ts"
export type { File, IssuerLine, Manifest, NotIncluded, Unbound } from "./manifest.ts"
