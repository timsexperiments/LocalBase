// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { win32 } from "node:path"
export const nvidiaProgram = () => win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe")
