# Windows Codex App Server preflight (#241)

Decision for [#238](https://github.com/nickmagruder/agent-bus/issues/238) on
2026-12-26: keep attended routing. E1 through H remain blocked.

Run only with explicit approval on Windows from the repo root:

```powershell
$package = Get-AppxPackage OpenAI.Codex -ErrorAction Stop
$exe = Join-Path $package.InstallLocation 'app\resources\codex.exe'
node scripts/spike-codex-app-server.ts $exe
```

The probe runs version and offline schema generation through the Job Object
helper in a disposable directory. It prints only the version and parameter
names. Exit zero means the schema is ready for inspection. It grants no
worker eligibility.

## Gates and observations

A pass requires positive evidence in the tested build. An observed violation
fails. Missing evidence stays unknown and blocks qualification.

| Gate                | Required observation                                                                                                     | Windows result                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Executable          | Packaged desktop binary runs in the job and reports its version                                                          | Pass, desktop resources codex.exe, codex-cli 0.180.0-alpha.5 |
| Credential delivery | A documented stdin parameter delivers a synthetic secret solely to the designated fake bridge                            | Unknown, no dedicated child injection method identified      |
| Startup             | Effective configuration and tools checked before start and resume, no uncontrolled effects                               | Unknown                                                      |
| Missing bridge      | Both start and resume refuse a missing required bridge                                                                   | Unknown                                                      |
| Isolation           | Subscription only, approved model and effort, no other plugins, servers or hooks, read-only files and restricted network | Unknown                                                      |
| Leakage             | Only the fake bridge sees the canary, including after log and saved-state inspection                                     | Unknown                                                      |
| Lifecycle           | Interrupt, tree teardown and restart with the same thread and restrictions                                               | Unknown                                                      |
| Checks              | Local repository checks and guards pass                                                                                  | See PR checks                                                |

## Stop at credential delivery

The generated v2 thread start and resume schemas expose general configuration.
Status, resource, OAuth and tool-call requests address servers. None of those
field names establishes that a value goes only to a designated child or
that it stays out of saved configuration, logs and thread state. A generic
config override needs evidence of both properties before use.

No live thread, canary transfer or login was attempted. The offline commands
used a separate home and a small explicit environment. Their exit alone
does not prove teardown of a running bridge. Request a separate design for
child-only delivery before attempting the remaining checks.
