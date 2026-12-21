// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The video package's errors (internal/video), with Go's messages. */
import { Data } from "effect"

/** ErrArtifactLimit: an artifact exceeds the per-job or aggregate limit. `fmt.Errorf("%w: <where>")`. */
export class ArtifactLimitError extends Data.TaggedError("ArtifactLimitError")<{
  /** per job | prepared, per job | aggregate */
  readonly where: string
}> {
  override get message(): string {
    return `video artifact exceeds its limit: ${this.where}`
  }
}

/** ErrBackendFailed: the backend reported the job failed. */
export class BackendFailedError extends Data.TaggedError("BackendFailedError")<{}> {
  override get message(): string {
    return "Video backend job failed."
  }
}

/** ErrBusy: a job is already running, or the manager is stopping. */
export class VideoBusyError extends Data.TaggedError("VideoBusyError")<{}> {
  override get message(): string {
    return "A local video job is already in progress."
  }
}

/** Codes of a failed backend exchange. */
export type ClientErrorCode =
  | "invalid_base_url"
  | "invalid_job_id"
  | "backend_response_too_large"
  | "backend_media_too_large"
  | "backend_response_invalid"
  | "backend_request_failed"

/** ClientError: a failed backend exchange. */
export class ClientError extends Data.TaggedError("ClientError")<{
  readonly code: ClientErrorCode
  readonly message: string
  /** the HTTP status of backend_request_failed; 0 otherwise */
  readonly status: number
}> {}

export const invalidResponse = (): ClientError =>
  new ClientError({
    code: "backend_response_invalid",
    message: "Video backend returned an invalid response.",
    status: 0
  })

/** Any other failure: Go's errors.New text, a transport or a file system error. */
export class VideoError extends Data.TaggedError("VideoError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const videoError = (message: string, cause?: unknown): VideoError =>
  cause === undefined ? new VideoError({ message }) : new VideoError({ message, cause })

/** An unknown thrown value as a VideoError carrying its message. */
export const fromUnknown = (cause: unknown): VideoError =>
  videoError(cause instanceof Error ? cause.message : String(cause), cause)
