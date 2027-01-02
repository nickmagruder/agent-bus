import { HOST_SESSION_ID } from '../shared/hook-protocol.ts';
import { postStyle } from '../shared/platform.ts';
import { redactSessionKeys } from '../shared/session-key.ts';
import { escapeSlackText } from '../shared/slack-text.ts';
import type { SessionRecord, Store } from './store.ts';

/**
 * The name and icon for a session's posts: its own project, or the project of
 * its open task while it holds exactly one, so a cross-project session's posts
 * say where it is working (#301). Every post a session causes uses it.
 */
export function sessionStyle(
  store: Pick<Store, 'openTaskProjects'>,
  session: SessionRecord,
): { username: string; icon: string } {
  const [only, ...others] = store.openTaskProjects(session.id);
  const project = only !== undefined && others.length === 0 ? only : session.project;
  return postStyle(session.platform, project);
}

/** How much of a session's purpose shows next to its bus ID (#479). */
const LABEL_PURPOSE_CHARS = 80;

/**
 * The purpose as one short escaped line, marked as the session's own words, or
 * nothing. It heads DMs with approval buttons and code blocks: a backtick could
 * pair with a block's fence, and a quote mark could close the marking.
 */
export function taskLabel(purpose: string | null): string {
  // Redacted before it is cut, so a cut can't leave part of a key (#107).
  const line = redactSessionKeys(purpose ?? '')
    .replace(/[`"]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(line);
  if (chars.length === 0) return '';
  const short =
    chars.length > LABEL_PURPOSE_CHARS
      ? `${chars.slice(0, LABEL_PURPOSE_CHARS - 1).join('')}…`
      : line;
  return ` (task: "${escapeSlackText(short)}")`;
}

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An "Open session" link into the desktop app on this computer, or nothing.
 * The broker builds the URL from an ID it checks here; no agent supplies one
 * (#479). Codex's hook session ID is its thread ID. Antigravity has no link
 * to a conversation.
 */
export function sessionLink(
  session: Pick<SessionRecord, 'platform' | 'surface' | 'appSessionId' | 'hostSessionId'>,
): string {
  if (session.surface !== 'desktop') return '';
  const { platform, appSessionId, hostSessionId } = session;
  let url: string | undefined;
  if (platform === 'claude' && hostSessionId && HOST_SESSION_ID.test(hostSessionId)) {
    url = `claude://claude.ai/epitaxy/${hostSessionId}`;
  } else if (platform === 'codex' && appSessionId && THREAD_ID.test(appSessionId)) {
    url = `codex://threads/${appSessionId}`;
  }
  return url ? ` · <${url}|Open session>` : '';
}
