#!/bin/sh
(
    set -eu

    fail() {
        printf 'Memory Companion: %s\n' "$1" >&2
        exit 1
    }

    command -v codex >/dev/null 2>&1 || fail 'Codex CLI is required on PATH.'
    command -v node >/dev/null 2>&1 || fail 'Node.js 22.13 or newer is required on PATH.'
    version=$(node --version) || fail 'Could not read the Node.js version.'
    release=${version#v}
    major=${release%%.*}
    minor=${release#*.}
    minor=${minor%%.*}
    [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; } ||
        fail "Node.js 22.13 or newer is required; found $version."

    source_dir=https://github.com/Jiaxuan-pole/codex-memory-companion
    if [ "${COMPANION_MARKETPLACE+x}" = x ]; then
        case "$COMPANION_MARKETPLACE" in
            /*) source_dir=$COMPANION_MARKETPLACE ;;
            *) fail 'COMPANION_MARKETPLACE must be an absolute local directory.' ;;
        esac
        [ -d "$source_dir" ] || fail "Marketplace directory not found: $source_dir"
    fi

    # Codex owns the Git checkout. Refresh only our own existing marketplace.
    added=$(codex plugin marketplace add "$source_dir" --json </dev/null)
    if [ -z "${COMPANION_MARKETPLACE:-}" ] && [ "$(printf '%s' "$added" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).alreadyAdded')" = true ]; then
        codex plugin marketplace upgrade companion </dev/null
    fi
    codex plugin add memory-companion@companion </dev/null
    printf '%s\n' 'Open a new Codex session and run /hooks to review Memory Companion before trusting its hooks.'
)
