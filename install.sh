#!/bin/bash
# Copies this config into ~/.config/herdr-app. Files it replaces are kept as <file>~.
# Copied, not symlinked: Herdr runs these scripts outside the sandbox, and the sandbox
# only keeps agents from writing to Herdr's own folder, not to this checkout.
set -euo pipefail
cd "$(dirname "$0")"

# Claude Code settings JSON (stdin) with the chat's hooks ($1, agent/claude-hooks) added: ours
# from an earlier install are replaced, the rest kept as they are.
merge_hooks() {
  jq --argjson h "$1" '
    .hooks = reduce ($h.hooks | to_entries[]) as $e (
      (.hooks // {}) | map_values(map(select(any(.hooks[]?; (.command // "") | test("/mods/chat/(ask|event)-hook\\.sh|/agent/tell-parent")) | not)) | select(length > 0));
      .[$e.key] += $e.value)'
}

# install.sh --remote <ssh host>: the runtime a remote agent's chat needs (README, Remote chat
# agents), and the chat's hooks in that machine's Claude Code settings.
if [ "${1:-}" = --remote ]; then
  host="${2:?Usage: install.sh --remote <ssh host>}"
  ssh -n "$host" 'mkdir -p ~/.config/herdr-app/mods/chat ~/.config/herdr-app/mods/artifacts/bin ~/.config/herdr-app/mods/parking/bin ~/.config/herdr-app/agent/agy-workspace/.agents/plugins/herdr/rules ~/.local/bin'
  rsync -rlptb agent "$host:.config/herdr-app/"
  rsync -rlptb mods/chat/{session.mjs,codex-tap.mjs,event-hook.sh,ask-hook.sh,restart.sh} "$host:.config/herdr-app/mods/chat/"
  rsync -rlptb mods/artifacts/{ARTIFACTS.md,markup.js} "$host:.config/herdr-app/mods/artifacts/"
  rsync -rlptb mods/artifacts/bin/herdr-artifact "$host:.config/herdr-app/mods/artifacts/bin/"
  rsync -rlptb mods/parking/bin/herdr-park "$host:.config/herdr-app/mods/parking/bin/"
  rsync -rlpt agent/instructions.md "$host:.config/herdr-app/agent/agy-workspace/.agents/plugins/herdr/rules/AGENTS.md"
  ssh -n "$host" 'ln -sfn ~/.config/herdr-app/mods/artifacts/bin/herdr-artifact ~/.local/bin/herdr-artifact; ln -sfn ~/.config/herdr-app/mods/parking/bin/herdr-park ~/.local/bin/herdr-park'
  if ssh -n "$host" '[ -d ~/.claude ]'; then
    # ssh -n: an ssh reading stdin would swallow the settings piped to jq.
    hooks="$(ssh -n "$host" '~/.config/herdr-app/agent/claude-hooks')"
    merged="$(ssh -n "$host" 'cat ~/.claude/settings.json 2>/dev/null || echo "{}"' | merge_hooks "$hooks")"
    [ -n "$merged" ] || { echo "Couldn't read $host's Claude Code settings; left them as they were." >&2; exit 1; }
    printf '%s\n' "$merged" | ssh "$host" '[ ! -f ~/.claude/settings.json ] || cp ~/.claude/settings.json ~/.claude/settings.json~; cat > ~/.claude/settings.json'
  fi
  echo "Installed the remote runtime on $host. Restart its agents to give them the chat's hooks."
  exit 0
fi

app="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
[ -d "$app" ] || { echo "No $app: start the Herdr app once first." >&2; exit 1; }
for tool in jq sandbox-exec; do
  command -v "$tool" >/dev/null || { echo "Missing $tool." >&2; exit 1; }
done

rsync -rlptb --exclude '*.default.txt' agent sandbox usage browser layouts mods keys.json "$app/"
# Sandbox lists are each person's own: started from the defaults, never replaced.
for list in allow deny; do
  [ -e "$app/sandbox/$list.txt" ] || cp "sandbox/$list.default.txt" "$app/sandbox/$list.txt"
done
# agy skips a rule that's a link, so its plugin gets Herdr's instructions as a copy (agent/launch).
mkdir -p "$app/agent/agy-workspace/.agents/plugins/herdr/rules" && cp agent/instructions.md "$app/agent/agy-workspace/.agents/plugins/herdr/rules/AGENTS.md"
# herdr-artifact and herdr-park on the PATH, for agents (agent/instructions.md): their mods'.
mkdir -p "$HOME/.local/bin" && ln -sfn "$app/mods/artifacts/bin/herdr-artifact" "$HOME/.local/bin/herdr-artifact"
ln -sfn "$app/mods/parking/bin/herdr-park" "$HOME/.local/bin/herdr-park"
# The chat's hooks in Claude Code's own settings, for a `claude` typed in a Herdr terminal
# (agent/claude-hooks).
claude_settings="$HOME/.claude/settings.json"
if [ -d "$HOME/.claude" ]; then
  [ -f "$claude_settings" ] && cp "$claude_settings" "$claude_settings~"
  merged="$({ cat "$claude_settings" 2>/dev/null || echo '{}'; } | merge_hooks "$("$app/agent/claude-hooks")")"
  # In place, so a settings.json that links elsewhere (dotfiles) stays a link.
  printf '%s\n' "$merged" > "$claude_settings"
fi
[ -f "$app/programs.json" ] && cp "$app/programs.json" "$app/programs.json~"
sed "s|__HOME__|$HOME|g" programs.json > "$app/programs.json"

echo "Installed into $app."
# The window picks the layout up at once; with no window open, it's there next start.
if herdr-app do layout.switch --name main-sandbox >/dev/null 2>&1; then
  echo "Switched the window to the main-sandbox layout."
else
  echo "Open Herdr and press cmd-shift-l until it shows the main-sandbox layout."
fi
command -v gh >/dev/null || echo "Optional: install gh and run gh auth login, for pull requests in the sidebar."
echo "Next: the Claude Code status line, in README.md."
