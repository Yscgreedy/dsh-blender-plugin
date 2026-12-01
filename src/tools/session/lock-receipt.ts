/** 协作锁回执文本（#27）：lock / unlock / locks 的列表渲染。 */
import { asRecord, text } from '../../contracts/dynamic.js'

const NL = String.fromCharCode(10)

/**
 * One line per lock, or an explicit "no locks" line.
 *
 * A lock row carries kind/name/note; the note is the human's reason ("I am
 * refining this"), so it stays in the receipt instead of being summarised away.
 */
export function formatLockRow(row: unknown): string {
  const lock = asRecord(row)
  return '· ' + text(lock.kind) + ':' + text(lock.name) + (lock.note ? ' · ' + text(lock.note) : '')
}

/** The receipt of lock / unlock / locks: released count (unlock only) + the lock list. */
export function formatLockResult(
  action: string,
  body: Record<string, unknown>,
  head: string,
): string {
  const released = action === 'unlock' ? ' · released=' + String(Number(body.released) || 0) : ''
  const rows = Array.isArray(body.locked) && body.locked.length
  const listed = rows ? (body.locked as unknown[]).map(formatLockRow).join(NL) : '· （没有协作锁）'
  return head + released + NL + listed
}
