// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared by the key reader and the SQLite statement cache.
export const KEY_ROW_COLUMNS = "id, name, prefix, key_hash, scopes, created_at, last_rotated_at, expires_at, revoked_at"
export const KEY_LOOKUP = `SELECT ${KEY_ROW_COLUMNS} FROM api_keys WHERE key_hash = ? ORDER BY created_at, id`
