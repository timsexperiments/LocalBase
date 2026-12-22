// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The listener a request arrived on, which the loopback rule reads. */
export interface SocketAddress {
  readonly address: string
  readonly port: number
}
