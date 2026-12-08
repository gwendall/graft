Output docs/assets/demo-reconcile.gif

Set Shell "bash"
Set FontSize 15
Set Width 1220
Set Height 540
Set Padding 22
Set BorderRadius 10
Set WindowBar Colorful
Set Theme "Catppuccin Mocha"
Set TypingSpeed 22ms
Set Framerate 20

Hide
Type "node docs/demo/setup-fixture.mjs >/dev/null && node /tmp/graft-demo/step-reconcile-seed.mjs >/dev/null" Enter
Sleep 2s
Type 'export HOME="/tmp/graft-demo/home" GRAFT_CACHE_DIR="/tmp/graft-demo/cache-reconcile" PATH="/tmp/graft-demo/bin:$PATH"' Enter
Type 'export PS1="\[\e[1;35m\]web-app (CI)\[\e[0m\] \[\e[1;36m\]❯\[\e[0m\] "' Enter
Type "cd /tmp/graft-demo/web-app && clear" Enter
Sleep 400ms
Show

Type "# 1. Autonomous CI reconcile gated by --verify (blocks broken pushes!)" Enter
Sleep 300ms
Type 'graft reconcile --remote --verify "node verify.mjs"; echo "exit code: $?"' Enter
Sleep 2.8s

Hide
Type "node /tmp/graft-demo/step-reconcile-fix.mjs && printf '\033[1A\033[2K'" Enter
Sleep 400ms
Type "printf '\033[1A\033[2K\r'" Enter
Sleep 200ms
Show

Type "# 2. Fix the bug -> --verify passes -> pushes deterministic upstream PR branch" Enter
Sleep 300ms
Type 'graft reconcile --remote --verify "node verify.mjs"; echo "exit code: $?"' Enter
Sleep 2.8s

Type "# 3. Next cron run while PR is open -> idempotent (zero force-push churn)" Enter
Sleep 300ms
Type "graft reconcile --remote" Enter
Sleep 3.5s
