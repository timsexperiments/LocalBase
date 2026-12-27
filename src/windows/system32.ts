// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { win32 } from "node:path"

/** A program Windows ships in System32. */
const system32 = (...path: Array<string>) => win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...path)

export const nvidiaProgram = () => system32("nvidia-smi.exe")
export const powershell = () => system32("WindowsPowerShell", "v1.0", "powershell.exe")
