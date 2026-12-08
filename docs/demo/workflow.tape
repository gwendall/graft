Output docs/assets/demo-workflow.gif

Set Shell "bash"
Set FontSize 15
Set Width 1220
Set Height 640
Set Padding 22
Set BorderRadius 10
Set WindowBar Colorful
Set Theme "Catppuccin Mocha"
Set TypingSpeed 22ms
Set Framerate 20

Hide
Type "node docs/demo/setup-fixture.mjs >/dev/null" Enter
Sleep 1.5s
Type 'export HOME="/tmp/graft-demo/home" GRAFT_CACHE_DIR="/tmp/graft-demo/cache" PATH="/tmp/graft-demo/bin:$PATH"' Enter
Type 'export PS1="\[\e[1;32m\]mobile-app\[\e[0m\] \[\e[1;36m\]❯\[\e[0m\] "' Enter
Type "cd /tmp/graft-demo/mobile-app && clear" Enter
Sleep 400ms
Show

Type "# 1. Graft from remote GitHub repo (zero local clone required)" Enter
Sleep 300ms
Type 'graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --exclude "**/*.test.*" --fork "theme.ts"' Enter
Sleep 2s

Type "head -n 5 src/vendor/ui-kit/Button.tsx" Enter
Sleep 2.2s

Hide
Type "node /tmp/graft-demo/step-diverge.mjs && printf '\033[1A\033[2K'" Enter
Sleep 1s
Type "printf '\033[1A\033[2K\r'" Enter
Sleep 200ms
Show

Type "# 2. Both sides edit Button.tsx + consumer customizes forked theme.ts" Enter
Sleep 300ms
Type "graft status --fetch" Enter
Sleep 2.4s

Type "# 3. Pull with real Git 3-way merge (keeps both edits + forked theme.ts)" Enter
Sleep 300ms
Type "graft pull" Enter
Sleep 2s

Type "tail -n 4 src/vendor/ui-kit/Button.tsx" Enter
Sleep 2s

Type "# 4. Push local fix back upstream via isolated PR worktree (headers stripped)" Enter
Sleep 300ms
Type 'graft push ui-kit --branch graft/fix-button --commit "fix(ui): default lg button" --remote' Enter
Sleep 3.5s
