// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * For setDefaultTimeout in files whose tests do much real work and measure no time: on a crowded computer that can take
 * longer than Bun's 5 seconds, and the limit is only there to end a test that hangs.
 */
export const HEAVY_WORK_MS = 30_000
