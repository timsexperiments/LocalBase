// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Model management, discovery, imports and the /_localbase/models routes for one gateway
 * (internal/gateway/admin/models): `import * as Models from "../gateway/admin/models/models.ts"`.
 */
export { defaultChatModelsAPI } from "./defaultModels.ts"
export { discoveryInstall, hubTokenOr, modelDiscoveryAPI, parseDiscovery } from "./discovery.ts"
export { ManagementFailure, MgmtError, safeFile, storageAt } from "./files.ts"
export {
  CANCEL_DETAIL,
  CANCEL_WAIT_MS,
  FAILED_DETAIL,
  Handler,
  INTERRUPTED_DETAIL,
  type Operation,
  type Options,
  PARTIAL_KEPT_DETAIL,
  type Placement,
  reportReads,
  type Runtimes,
  storedPlacement
} from "./handler.ts"
export { authProfilesAPI, backendsAPI, modelBackendAPI, modelImportsAPI } from "./imports.ts"
export { modelManagementAPI } from "./management.ts"
export { modelMetadata } from "./metadata.ts"
export { pendingNextLoad, placementAPI, placementJSON, placementRuntimeState } from "./placement.ts"
export { loadedRuntime, UNLOAD_WAIT_MS, unloadAPI } from "./unload.ts"
