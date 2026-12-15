#!/bin/sh
# Starts ZScode on macOS and Linux: sh start.sh
# The first time, it also sets everything up: Python packages in .venv,
# Claude Code, and signing in to Claude.
cd "$(dirname "$0")" || exit 1

pause() { printf '%s' "${1:-Press Enter to continue...}"; read -r _; }
ask() {
    printf '%s [y/n] ' "$1"; read -r reply
    case "$reply" in [Yy]*) return 0 ;; *) return 1 ;; esac
}
fail() { echo; echo "  $1"; echo; pause "Press Enter to close..."; exit 1; }

VPY=.venv/bin/python

# ----- 1. Python packages -----
if ! { [ -x "$VPY" ] && "$VPY" -c 'import flask' 2>/dev/null; }; then
    echo
    echo "  ZScode setup"
    echo
    echo "  This installs the app's packages into this folder and makes sure"
    echo "  Claude Code is installed and signed in. It only happens once."
    echo
    pause

    echo
    echo "  Looking for Python 3.10 or newer..."
    PY=""
    for cand in python3 python; do
        if command -v "$cand" >/dev/null 2>&1 &&
           "$cand" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
            PY="$cand"; break
        fi
    done
    if [ -z "$PY" ]; then
        echo
        echo "  Python 3.10 or newer was not found."
        if [ "$(uname)" = "Darwin" ]; then
            echo "  Download it from https://www.python.org/downloads/ , install it,"
            open "https://www.python.org/downloads/" 2>/dev/null
        else
            echo "  Install it with your system's package manager, for example:"
            echo "      sudo apt install python3 python3-venv"
        fi
        fail "then run this again."
    fi
    echo "  Found $("$PY" --version 2>&1)"

    echo
    echo "  Installing packages (this can take a minute)..."
    if [ ! -x "$VPY" ]; then
        rm -rf .venv  # may be left over from a failed run
        "$PY" -m venv .venv ||
            fail "Could not create the .venv folder. On Ubuntu/Debian run: sudo apt install python3-venv  - then run this again."
    fi
    "$VPY" -m pip install --quiet --disable-pip-version-check --upgrade pip >/dev/null 2>&1
    "$VPY" -m pip install --quiet --disable-pip-version-check flask ||
        fail "Installing failed. Check your internet connection, then run this again."
    # On Linux pywebview needs extra system packages, so the app opens in the browser there.
    if [ "$(uname)" = "Darwin" ]; then
        "$VPY" -m pip install --quiet --disable-pip-version-check pywebview ||
            echo "  Could not install pywebview, so the app will open in your browser."
    fi
fi

# ----- 2. Claude Code -----
CLAUDE="$(command -v claude 2>/dev/null)"
[ -z "$CLAUDE" ] && [ -x "$HOME/.local/bin/claude" ] && CLAUDE="$HOME/.local/bin/claude"
if [ -z "$CLAUDE" ]; then
    echo
    echo "  Claude Code is not installed. The app needs it to review code."
    if ask "  Install Claude Code now?"; then
        curl -fsSL https://claude.ai/install.sh | bash
        [ -x "$HOME/.local/bin/claude" ] && CLAUDE="$HOME/.local/bin/claude"
    fi
    [ -z "$CLAUDE" ] && fail "Install Claude Code (see https://docs.claude.com/en/docs/claude-code/setup), then run this again."
fi

# ----- 3. Signing in -----
logged_in() { "$CLAUDE" auth status 2>/dev/null | grep -q '"loggedIn": true'; }
if ! logged_in; then
    echo
    echo "  You need to sign in to Claude (a paid Claude plan is required)."
    echo "  A browser window will open - sign in there, then come back here."
    echo
    pause
    "$CLAUDE" auth login
    logged_in || fail "Sign-in did not finish. Run this again to retry."
fi

# ----- 4. Start the app -----
"$VPY" app.py
pause "Press Enter to exit..."
