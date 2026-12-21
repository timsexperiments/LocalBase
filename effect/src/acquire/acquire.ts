// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Resolves and downloads model artifacts from Hugging Face, direct HTTP(S) URLs and local files into
 * staging, validates them, and publishes them (internal/acquire). Acquisition is independent of
 * whether any backend can run the result.
 */
export {
  ADDRESS_REFUSED_MESSAGE,
  CODE_ADDRESS_REFUSED,
  CODE_LOCAL_PATH,
  CODE_PRIVATE_ADDRESS,
  DowngradeError,
  LOCAL_PATH_MESSAGE,
  PRIVATE_ADDRESS_MESSAGE,
  PRIVATE_ADDRESS_ON_HOST,
  RefusedError,
  redirectPolicy
} from "./client.ts"
export {
  type DownloadError,
  fetchPinned,
  fetchPlan,
  Fetched,
  fileSha256,
  HashMismatchError,
  importPlan,
  NOTE_CANNOT_RESUME,
  NOTE_FETCHED_AGAIN,
  type Result
} from "./fetch.ts"
export {
  checkSpace,
  CODE_CANCELLED,
  CODE_NO_SPACE,
  CODE_TIMED_OUT,
  CODE_TOO_LARGE,
  CODE_TOO_MANY,
  IMPORT_DEADLINE_MS,
  pruneStaging,
  removeStaging
} from "./limits.ts"
export {
  CUSTOM_SOURCE_WARNING,
  importedDir,
  INSECURE_HTTP_WARNING,
  marshalPlan,
  marshalProgress,
  type Plan,
  type PlannedFile,
  planJson,
  type Progress,
  stagingDir,
  WARN_CUSTOM_SOURCE,
  WARN_INSECURE_HTTP,
  WARN_LOCAL_FILE,
  WARN_UNKNOWN_SIZE,
  type Warning
} from "./plan.ts"
export {
  AcquireError,
  HF_PROFILE_ID,
  hfEndpoint,
  loadProfiles,
  origin,
  type Profile,
  Profiles,
  type PublicProfile,
  publicProfile,
  Redactor,
  redactUrl,
  removeProfile,
  saveProfile,
  validate as validateProfile
} from "./profiles.ts"
export { type Request, resolve, type ResolveError } from "./resolve.ts"
