// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isForService } from "../conf/environment.ts"
import { ServiceError } from "../service/errors.ts"
import type { Observation, Runner } from "../service/manager.ts"
import type { Metadata } from "../service/render.ts"
import { hash } from "../root/canonical.ts"
import { privatePath } from "./access.ts"
import { powershell } from "./system32.ts"

export const TASK_MANAGER = "windows-task"
export const taskFile = (root: string) => join(root, "service", "windows-task.json")

// Paths are data. Never interpolate them into PowerShell syntax or expose OTLP headers in task XML.
export const taskCommand = (
  m: Metadata,
  op: "observe" | "start" | "stop" | "enable" | "disable" | "remove",
  program = ""
) => {
  const root = dirname(dirname(m.definitionPath))
  const data = Buffer.from(JSON.stringify({ name: m.serviceId, root, program })).toString("base64")
  const command = `
$ErrorActionPreference="Stop"
$c=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json
$s=New-Object -ComObject Schedule.Service
$s.Connect()
$f=$s.GetFolder("\\")
$name=$c.name
$t=$f.GetTasks(1) | Where-Object Name -eq $name
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($t) {
 $def=$t.Definition
 $principal=$def.Principal.UserId
 if ($principal -notlike 'S-1-*') {
   $principal=([Security.Principal.NTAccount]::new($principal)).Translate([Security.Principal.SecurityIdentifier]).Value
 }
 if ($principal -ne $user -or $def.RegistrationInfo.Source -ne $name -or $def.Actions.Count -ne 1 -or
     $def.Actions.Item(1).WorkingDirectory -ne $c.root -or $def.Actions.Item(1).Arguments -ne '--windows-task') {
   throw "Existing task does not belong to this LocalBase user and root"
 }
}
switch ('${op}') {
 'observe' { if (!$t) { 'missing' } else { [string]$t.State + ':' + [int]$t.Enabled + ':' + [long]$t.LastTaskResult } }
 'enable' { if ($t) { $t.Enabled=$true } }
 'disable' { if ($t) { $t.Enabled=$false } }
 'stop' { if ($t) { $t.Enabled=$false; $t.Stop(0) } }
 'remove' { if ($t) { $f.DeleteTask($name,0) } }
 'start' {
   $d=$s.NewTask(0)
   $d.RegistrationInfo.Source=$name
   $d.Principal.UserId=$user
   $d.Principal.LogonType=3
   $d.Principal.RunLevel=0
   $d.Settings.ExecutionTimeLimit='PT0S'
   $d.Settings.DisallowStartIfOnBatteries=$false
   $d.Settings.StopIfGoingOnBatteries=$false
   $d.Settings.MultipleInstances=2
   $d.Settings.RestartInterval='PT1M'
   $d.Settings.RestartCount=3
   $trigger=$d.Triggers.Create(9)
   $trigger.UserId=$user
   $a=$d.Actions.Create(0)
   $a.Path=$c.program
   $a.WorkingDirectory=$c.root
   $a.Arguments='--windows-task'
   $task=$f.RegisterTaskDefinition($name,$d,6,$user,$null,3)
   try { $null=$task.Run($null) } catch { $task.Enabled=$false; throw }
 }
}`
  return [powershell(), "-NoProfile", "-NonInteractive", "-Command", command]
}

export const taskOperation = (runner: Runner, m: Metadata, op: Parameters<typeof taskCommand>[1], program = "") =>
  Effect.flatMap(runner(taskCommand(m, op, program)), (r) =>
    r.code === 0
      ? Effect.succeed(r.stdout.trim())
      : Effect.fail(new ServiceError({ message: "Task Scheduler " + op + " failed: " + r.stderr.trim() }))
  )

export const observeTask = (runner: Runner, m: Metadata) =>
  Effect.gen(function* () {
    const result = yield* taskOperation(runner, m, "observe")
    if (!/^(missing|[0-4]:[01]:-?\d+)$/.test(result))
      return yield* new ServiceError({ message: "Unexpected Task Scheduler response" })
    const [state, flag, code] = result.split(":")
    const loaded = result !== "missing"
    const enabled = flag === "1"
    const active = state === "2" || state === "4"
    // Ready describes the schedule, not the last process. A new task may have
    // no result yet (SCHED_S_TASK_HAS_NOT_RUN); a user stop disables the task.
    const failed = state === "0" || (enabled && state === "3" && Number(code) !== 0 && Number(code) !== 0x41303)
    return {
      available: true,
      loaded,
      active,
      enabled,
      failed,
      stopping: false,
      pid: 0,
      restarts: undefined,
      state: !loaded ? "missing" : failed ? "failed" : state === "2" ? "queued" : active ? "running" : "stopped"
    } satisfies Observation
  })

// Only the compiled gateway accepts the scheduler entry point. The service definition is private.
export function taskArguments(): string[] {
  const root = process.cwd(),
    file = taskFile(root)
  if (!privatePath(root) || !privatePath(dirname(file)) || !privatePath(file))
    throw Error("Windows service files must be private")
  const d = JSON.parse(readFileSync(file, "utf8"))
  if (
    d.root !== root ||
    typeof d.token !== "string" ||
    !d.token ||
    d.serviceId !== "LocalBase-" + hash(root) ||
    d.program !== process.execPath ||
    typeof d.installMissing !== "boolean"
  )
    throw Error("Invalid Windows service definition")
  // An older version called them otel.
  for (const [name, value] of Object.entries(d.variables ?? d.otel ?? {}))
    if (isForService(name) && typeof value === "string") process.env[name] = value
  process.env.LOCALBASE_SERVICE_ID = d.serviceId
  process.env.LOCALBASE_SERVICE_TOKEN = d.token
  return ["--root", root, "serve", ...(d.installMissing ? ["--install-missing"] : [])]
}
