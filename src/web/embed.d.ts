// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Embedded files, imported `with { type: "file" }` (a path) or `with { type: "text" }` (the text). */
declare module "*.bin" {
  const path: string
  export default path
}
declare module "*.css" {
  const value: string
  export default value
}
declare module "*.png" {
  const path: string
  export default path
}
declare module "*.svg" {
  const path: string
  export default path
}
declare module "*.woff2" {
  const path: string
  export default path
}
declare module "*.webmanifest" {
  const path: string
  export default path
}
declare module "*.txt" {
  const path: string
  export default path
}
declare module "*/PINS" {
  const path: string
  export default path
}
declare module "*-LICENSE" {
  const path: string
  export default path
}
declare module "*.js" {
  const path: string
  export default path
}

declare module "*.mjs" {
  const path: string
  export default path
}

declare module "*.gz" {
  const path: string
  export default path
}
