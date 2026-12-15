# Launch an interactive Codex CLI session with a process-scoped bus surface.
$previousSurface = $env:AGENT_BUS_HOOK_SURFACE
try {
    $env:AGENT_BUS_HOOK_SURFACE = 'cli'
    & codex --no-daemon @args
} finally {
    $env:AGENT_BUS_HOOK_SURFACE = $previousSurface
}
