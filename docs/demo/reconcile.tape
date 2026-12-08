Output docs/assets/demo-reconcile.gif

Set Shell "bash"
Set FontSize 15
Set Width 1160
Set Height 440
Set Padding 24
Set BorderRadius 12
Set WindowBar Colorful
Set Theme "Catppuccin Mocha"
Set TypingSpeed 22ms
Set Framerate 20

Hide
Type "node docs/demo/setup-fixture.mjs >/dev/null && node /tmp/graft-demo/step-reconcile-seed.mjs >/dev/null" Enter
Sleep 2s
Type 'export HOME="/tmp/graft-demo/home" GRAFT_CACHE_DIR="/tmp/graft-demo/cache-reconcile" PATH="/tmp/graft-demo/bin:$PATH" FORCE_COLOR=1' Enter
Type 'export PS1="\[\e[1;35m\]web-app (CI)\[\e[0m\] \[\e[1;36m\]❯\[\e[0m\] "' Enter
Type "cd /tmp/graft-demo/web-app && clear" Enter
Sleep 400ms
Show

Type 'graft reconcile --remote --verify "node verify.mjs"' Enter
Sleep 2.6s

Hide
Type "node /tmp/graft-demo/step-reconcile-fix.mjs && printf '\033[1A\033[2K'" Enter
Sleep 400ms
Type "printf '\033[1A\033[2K\r'" Enter
Sleep 200ms
Show

Type 'graft reconcile --remote --verify "node verify.mjs"' Enter
Sleep 2.6s

Type "graft reconcile --remote" Enter
Sleep 3.5s
