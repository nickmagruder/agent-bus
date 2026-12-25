/** The agent platforms the broker accepts. Each has its own bearer token. */
export const PLATFORMS = ['claude', 'codex', 'copilot', 'antigravity'] as const;

export type Platform = (typeof PLATFORMS)[number];

/** Platforms whose CLIs the broker can start as headless workers (Phase 5 Wave 2, #175). */
export const WORKER_PLATFORMS = [
  'claude',
  'antigravity',
  'copilot',
] as const satisfies readonly Platform[];

export type WorkerPlatform = (typeof WORKER_PLATFORMS)[number];

/** How each platform's posts look in Slack (`chat:write.customize`). */
export const PLATFORM_STYLE: Record<Platform, { label: string; icon: string }> = {
  claude: { label: 'Claude Code', icon: ':large_orange_circle:' },
  codex: { label: 'Codex', icon: ':white_circle:' },
  copilot: { label: 'Copilot', icon: ':large_purple_circle:' },
  antigravity: { label: 'Antigravity', icon: ':large_blue_circle:' },
};

/**
 * The name and icon of a post, e.g. "Claude Code · agent-bus" with the
 * platform's circle. For a session's posts use `sessionStyle`, which picks the project.
 */
export function postStyle(platform: Platform, project: string): { username: string; icon: string } {
  const { label, icon } = PLATFORM_STYLE[platform];
  return { username: `${label} · ${project}`, icon };
}
