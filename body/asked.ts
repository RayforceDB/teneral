import type { Past } from '../brain/past';
import type { ToolContext } from './tools';

/** The past a tool asks: the one the body opened, which answers from the database. A tool reads nothing of the journal for itself. */
export function pastOf(ctx: ToolContext): Past {
  return ctx.past;
}
