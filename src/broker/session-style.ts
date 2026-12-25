import { postStyle } from '../shared/platform.ts';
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
