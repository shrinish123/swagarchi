import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TrajectoryEvent } from './trajectory.js';

/**
 * Writing trajectories somewhere they survive the process.
 *
 * A trajectory that only exists in memory can be linted by a test and by
 * nothing else. The point of recording runs was to be able to answer "did the
 * agent actually do the right thing yesterday" — which needs a file.
 *
 * Two rules the format follows, both inherited from the schema's stance on
 * what may be written down:
 *
 *   - **No message bodies.** `MessageEvent.text` is what the user typed and
 *     what we replied; it is the one thing here that is personal data. It is
 *     replaced with a length, because every invariant that reads messages —
 *     the restaurant-switch warning check — only needs to know a message
 *     happened and what it matched, and that match is evaluated before this
 *     runs. Nothing downstream needs the words.
 *   - **Append-only, line-per-event.** A crash mid-write costs one line, not
 *     the file, and `parseJsonl` skips nothing else.
 */

export interface FileSinkOptions {
  /** Path to the JSONL file. Parent directories are created. */
  file: string;
  /**
   * Keep the text of outbound messages. Off by default. Useful when replaying
   * a run locally to debug the linter's warning rules; never in production.
   */
  keepMessageText?: boolean;
}

/**
 * A sink for `RecorderOptions.sink` that appends redacted JSONL.
 *
 * Synchronous writes: the recorder's contract is that recording cannot fail the
 * path it observes, and an async write would need a queue whose failure mode is
 * losing events at exactly the moment something went wrong.
 */
export function fileSink(options: FileSinkOptions): (event: TrajectoryEvent) => void {
  let ready = false;
  return (event) => {
    if (!ready) {
      mkdirSync(dirname(options.file), { recursive: true });
      ready = true;
    }
    appendFileSync(options.file, `${JSON.stringify(redact(event, options))}\n`);
  };
}

function redact(event: TrajectoryEvent, options: FileSinkOptions): TrajectoryEvent {
  if (event.kind !== 'message' || options.keepMessageText === true) return event;
  return { ...event, text: `<${event.text.length} chars>` };
}
