# Codex quota observations

[Issue #242](https://github.com/nickmagruder/agent-bus/issues/242) covers the
quota checks and attended pilot. [Issue #240](https://github.com/nickmagruder/agent-bus/issues/240)
tracks which paths qualify for the pilot.

## App Server and card

On 2026-12-12 at 22:10 Pacific, Codex CLI 0.177.1's generated
`GetAccountRateLimitsResponse` schema and a read-only App Server query showed
that the live `rateLimits` snapshot matched the `codex` map entry in both
slots. No other map entries were present. This comparison uses percentages
and reset times from the installed binary, with account and credit fields
excluded. The platform card has no model context, so model-specific pools
are outside its coverage. See the
[App Server rate-limit fields](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt).

| Source              | Observed (Pacific) | 5-hour left | 5-hour reset   | Weekly left | Weekly reset     |
| ------------------- | ------------------ | ----------- | -------------- | ----------- | ---------------- |
| Live App Server     | 22:10              | 61%         | 02:24 next day | 94%         | 2026-12-19 21:24 |
| Running broker card | 22:02              | 79%         | 02:24 next day | —           | —                |

The card preserved the same reset time and exposed its older observation
time. Eight minutes separated the observations, so the percentages cannot
be compared at a common timestamp. The card reports the tightest observed
window. Use a current window reading when the full reset schedule matters.

At 22:14 Pacific, a second CLI reading returned 51% left in the five-hour
window and 92% left in the weekly window, with the same resets. The branch's
in-memory broker recorded both values at the CLI observation time. The card
reported 51% left, the five-hour reset, and the matching observation time.

## Attended pilot

No pilot tasks ran as of 2026-12-12. The pilot needs a verified attended path
from #240 and three comparable synthetic tasks coordinated with Nick.
Record the model, effort, elapsed time, before and after quota by window,
concurrent use, completion, and rework for each run. Select by capability
first, then projected headroom through reset, including in-flight work and
a reserve for the coordinating session.
