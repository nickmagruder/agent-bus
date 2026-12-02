# Upstream

Every file here (`SKILL.md`, the three prompt templates, `references/` and `scripts/`) is vendored verbatim from
[obra/superpowers](https://github.com/obra/superpowers/tree/main/skills/subagent-driven-development)
(MIT License, Copyright (c) 2025 Jesse Vincent). `UPSTREAM.md` is the only
local file.

- Commit: `22f0b463e7a5e579904dd6211a520321035526f7` (2026-11-03)
- Listing: <https://www.skills.sh/obra/superpowers/subagent-driven-development>

Keep the vendored files unedited so they can be refreshed by copying the
upstream files over them. The vendored Markdown is excluded from markdownlint and Prettier because
upstream formatting doesn't follow this repo's rules.

writing-plans, executing-plans, subagent-driven-development and
using-git-worktrees are installed together: writing-plans hands its plan to
one of the two executors, and both set up a worktree first. How clankers
uses them (where plans live, which superpowers skills aren't installed and
what stands in for them) is in clankers `standards/docs.md` "Implementation plans".

## Review

2026-12-02, per `standards/skills.md`, all four skills at the commit above:

- Source: `obra/superpowers` is Jesse Vincent's own repo (the superpowers
  author), MIT, about 330k stars.
- Read every file (20 in all). No network calls or URLs to fetch, no reads
  of credentials or config, no instructions to hide actions, skip
  confirmations or change permissions. No zero-width or bidi characters;
  non-ASCII is only dashes, arrows and status emoji.
- Scripts (bash, in executing-plans and subagent-driven-development) only run
  local `git` read commands and write a per-plan scratch folder under
  `<repo>/.superpowers/sdd/`, which they git-ignore with its own
  `.gitignore`.
- No packages installed or imported, so nothing to run through Socket.

## License

MIT License

Copyright (c) 2025 Jesse Vincent

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
