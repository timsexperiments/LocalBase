// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a program the gateway starts gets from its environment: only what is named here, so a
 * credential the gateway was started with stays behind whatever it is called.
 */

const NAMES = new Set([
  ...["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "TZ", "LANG", "LANGUAGE"],
  ...["LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH"],
  // The Vulkan loader finds drivers, and drivers cache shaders, under these.
  ...["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_HOME", "XDG_DATA_DIRS", "XDG_RUNTIME_DIR"],
  ...["DRI_PRIME", "GPU_DEVICE_ORDINAL"],
  // Windows programs fail to start or to find their DLLs without these.
  ...["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"],
  ...["PROGRAMDATA", "PROGRAMFILES", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"]
])

const FAMILIES = [
  ...["LC_", "OMP_", "GGML_", "MTL_", "METAL_", "VK_", "MESA_", "RADV_"],
  ...["CUDA_", "NVIDIA_", "HIP_", "HSA_", "ROCR_", "ROCM_"]
]

/** NVIDIA_API_KEY is a credential for a hosted service, in a family of driver settings. */
const CREDENTIAL = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/

const allowed = (name: string): boolean => {
  const upper = name.toUpperCase() // Windows ignores the case of a name
  return NAMES.has(upper) || (FAMILIES.some((family) => upper.startsWith(family)) && !CREDENTIAL.test(upper))
}

/** What a child gets of an environment: this process's unless given. */
export const inherited = (env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) if (value !== undefined && allowed(name)) out[name] = value
  return out
}
