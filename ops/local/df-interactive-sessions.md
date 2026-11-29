# Interactive Herdr role-session recovery

These units are templates only; rendering or copying them does not enable any timer or service.
Render `@NODE@`, `@REPO@`, `@STATE_DIR@`, `@AGY@`, `@HC@`, `@SPACE@`, and `@ROLE@`/`@ROLES@` explicitly.

Recommended order for an operator-approved installation:

1. Install `df-herdr-postboot-resume.service` so it is ordered before the Herdr core service. The service only copies eligible prior-boot snapshot entries into the private armed queue; it performs no HC I/O before core startup. Live verification happens in the shell claim with read-only pinned `hc get --json -- ADDRESS`.
2. Install `df-interactive-snapshot.service` and `df-interactive-snapshot.timer`; the timer uses `OnBootSec=60s`, `OnUnitActiveSec=60s`, and `AccuracySec=1s` and snapshots only attested live role tabs.
3. Opt in one interactive role shell at a time by sourcing the rendered `df-herdr-role-resume.bash` from that shell's Bash startup configuration. The hook reads `HC_TERMINAL_ID` directly and passes its current `$$` and consumes only the matching boot/address claim before `exec`ing the pinned AGY binary with the validated session id.
4. Keep the state directory outside the repository, owned by the user and mode `0700`. A claim is persisted as consumed before the session id is printed; repeated postboot runs cannot re-arm it.

No component sends keystrokes, launches a terminal, or resumes `latest`. If any binding is absent or ambiguous, the hook does nothing. Snapshots and claims store only exact role/space/session/address plus SHA-256 cwd bindings, never raw paths, argv, prompts, or tails.
