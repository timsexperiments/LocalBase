#!/bin/sh
exec bun "$(dirname "$0")/e2e.ts" "$@"
