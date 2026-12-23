// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a run is asked for, what it reports and how it fails. */
import { Data, type Effect } from "effect"
import type * as GatewayConfig from "../conf/GatewayConfig.ts"
import { errorText } from "../shared/errors.ts"

export interface ServeOptions extends GatewayConfig.ServeFlags {
  /** The least severe event logged (`--log-level`). */
  readonly logLevel?: number | undefined
  /** Prepares the root before the run opens it: the command line creates it and a first configuration. */
  readonly open?: Effect.Effect<void, OpenFailed> | undefined
  /** Print the events on stderr as well (false: `--json`). */
  readonly eventsToStderr?: boolean | undefined
  /** Connection caps; undefined takes the saved setting, else the default. */
  readonly maxConnections?: number | undefined
  readonly maxConnectionsPerIp?: number | undefined
  /** What was asked of each media runtime (stt, tts, image, video); one left out is on, where configured. */
  readonly media?: Readonly<Record<string, MediaOptions>> | undefined
  /** Serve even as root (`--allow-root`). */
  readonly allowRoot?: boolean | undefined
  /** Download selected models that are missing (`--install-missing`, or the configuration says to). */
  readonly installMissing?: boolean | undefined
  /** Load models that don't fit in memory too (`--bypass-memory-check`). */
  readonly bypassMemoryCheck?: boolean | undefined
  /** Bounds on detached chat runs, in bytes; undefined for the defaults. */
  readonly runMemoryLimit?: number | undefined
  readonly runsMemoryLimit?: number | undefined
  /** Told how the run goes, for the command line's output. */
  readonly reporter?: Reporter | undefined
  /** The user the run is as (tests); undefined is process.geteuid. */
  readonly effectiveUid?: (() => number) | undefined
  /** Runs once the run listens for stop signals (tests), so a test can stop it then. */
  readonly afterSignals?: (() => void) | undefined
  /** Runs when the stop begins (tests); undefined is labStopStuck. */
  readonly stopStuck?: Effect.Effect<void> | undefined
}

/** What was asked of one media runtime: off, or a host and port (0 or undefined: the port block's, else the usual one). */
export interface MediaOptions {
  readonly off?: boolean | undefined
  readonly host?: string | undefined
  readonly port?: number | undefined
}

export interface Reporter {
  /** Once, before anything starts: the run's output comes as it happens. */
  readonly streaming?: (() => void) | undefined
  /** Once the gateway listens: its address, which kinds are enabled, and the first-run sign-in link ("" for none). */
  readonly started: (baseURL: string, enabled: Readonly<Record<string, boolean>>, loginLink: string) => void
  /** After a stop that went as asked. */
  readonly stopped: () => void
}

/** A refusal of what the run was asked for: the command line answers it as bad input (exit 2). */
export class BadInput extends Data.TaggedError("BadInput")<{ readonly message: string }> {}

/** What the run's opener (ServeOptions.open) failed with. */
export class OpenFailed extends Data.TaggedError("OpenFailed")<{ readonly cause: unknown }> {
  override get message(): string {
    return errorText(this.cause)
  }
}

/** The listener failed after it started serving: the run stops in order and fails (exit 1). */
export class ListenerFailed extends Data.TaggedError("ListenerFailed")<{ readonly cause: unknown }> {
  override get message(): string {
    return "listener failed: " + errorText(this.cause)
  }
}
