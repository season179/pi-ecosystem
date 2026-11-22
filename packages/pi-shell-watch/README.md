# Pi Shell Watch

Run long shell commands without blocking Pi. Pi 1.6.0 and Node.js 22 or later are required.

From a local checkout, use `pi install /absolute/path/to/pi-ecosystem/packages/pi-shell-watch`. If Pi already loads another package that registers these tools, replace its package entry instead of loading both.

- `shell_watch` starts a foreground command through `/bin/sh -c` in the session's working directory. Set a timeout in milliseconds and optionally `wake: false` to report without starting an idle turn.
- `shell_watches` lists this session's watches and wake budget. No polling needed.
- `shell_unwatch` stops one watch by ID or all with `all: true`, without a completion report.

Each session allows 8 armed watches and 20 attempted idle wakes between interactive or RPC inputs. This package does not read `herdr.json`.

No stdin or attachment to existing processes. Timeout, stop, reload, session replacement, and shutdown end the owned process group with SIGTERM, then SIGKILL after a five-second grace if needed. This also cleans up same-group descendants left behind when the command exits. Fully detached descendants are not owned.

Reports contain only a bounded tail of untrusted output. Don't put secrets in command text or output; verify the result separately.
