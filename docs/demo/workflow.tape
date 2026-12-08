Output docs/assets/demo-workflow.gif

Set Shell "bash"
Set FontSize 15
Set Width 1160
Set Height 500
Set Padding 24
Set BorderRadius 12
Set WindowBar Colorful
Set Theme "Catppuccin Mocha"
Set TypingSpeed 22ms
Set Framerate 20

Hide
Type "node docs/demo/setup-fixture.mjs >/dev/null" Enter
Sleep 1.5s
Type 'export HOME="/tmp/graft-demo/home" GRAFT_CACHE_DIR="/tmp/graft-demo/cache" PATH="/tmp/graft-demo/bin:$PATH" FORCE_COLOR=1' Enter
Type 'export PS1="\[\e[1;32m\]mobile-app\[\e[0m\] \[\e[1;36m\]❯\[\e[0m\] "' Enter
Type "cd /tmp/graft-demo/mobile-app && clear" Enter
Sleep 400ms
Show

Type 'graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork "theme.ts"' Enter
Sleep 2s

Hide
Type "node /tmp/graft-demo/step-diverge.mjs && printf '\033[1A\033[2K'" Enter
Sleep 1s
Type "printf '\033[1A\033[2K\r'" Enter
Sleep 200ms
Show

Type "graft status --fetch" Enter
Sleep 2.2s

Type "graft pull" Enter
Sleep 2s

Type 'graft push ui-kit --branch graft/fix-button --commit "fix(ui): default lg" --remote' Enter
Sleep 3.5s
