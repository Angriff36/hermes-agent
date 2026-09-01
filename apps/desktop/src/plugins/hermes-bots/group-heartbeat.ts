/**
 * Group-chat heartbeat: the room's only autopilot trigger.
 *
 * The rest of the group round-trip engine is turn-based — `runGroupChatRounds`
 * is started exclusively from `sendToGroupChat`, which is invoked only when a
 * human message lands. This module adds the one thing that doesn't exist there:
 * a timer that wakes a room to surface genuine cron results, so a bot lane can
 * report real work without a human having to post first.
 *
 * Design constraints (lock in group-rounds.ts / group-chat.ts):
 *  - We drive `runGroupChatRounds` DIRECTLY, NOT through `sendToGroupChat`.
 *    `sendToGroupChat` stamps the entry `name: 'You'` and applies the
 *    hold/"needs-you"/termination directives as though the user had spoken
 *    (group-rounds.ts:1005) — a bot-authored heartbeat must not clear a sticky
 *    hold or badge the room as needing the user.
 *  - We only inject when the room is NOT already mid-drive: a live loop reads
 *    fresh `room.log` deltas every round, so appending under a running loop
 *    would both mutate a conversation in flight and risk a duplicate drive.
 *  - We only surface NEW cron results (jobs with `last_run_at` past the last
 *    time we surfaced for that group). No synthetic "hey, keep going" noise.
 *  - Daytime gate: early and late hours stay quiet.
 */

import { host } from '@hermes/plugin-sdk'

import { $groupChats, appendGroupChatEntry, mintGroupThreadId, updateGroupChat } from './group-chat'
import { runGroupChatRounds } from './group-rounds'
import { requestForBot } from './routing'
import type { GroupMember, RoutineJob } from './types'

/** Polar-poll the store every 30 minutes; injection only fires during daytime. */
const HEARTBEAT_POLL_MS = 30 * 60 * 1000
/** Only surface jobs run after the last injection for this group. */
const NEVER_SURFACED = 0
/** Local hours the heartbeat is allowed to inject (8am – 8pm inclusive). */
const DAY_START_HOUR = 8
const DAY_END_HOUR = 20
/** Cap the digest so a busy room doesn't get a wall of text. */
const DIGEST_MAX_JOBS = 10

/** The slice of the plugin context the scheduler needs to park its timer. */
interface HeartbeatContext {
  onDispose?: (fn: () => void) => void
}

/** Per-group watermark: the newest `last_run_at` we already surfaced. */
const lastSurfacedAt: Record<string, number> = {}

/** Pretty-print a job's most recent run, used to build the room digest. */
function relativeAgo(msEpoch: number, now: number): string {
  const deltaSec = Math.round((now - msEpoch) / 1000)
  if (deltaSec < 60) return 'just now'
  if (deltaSec < 3600) return `${Math.round(deltaSec / 60)}m ago`
  if (deltaSec < 86400) return `${Math.round(deltaSec / 3600)}h ago`
  return `${Math.round(deltaSec / 86400)}d ago`
}

/** True when the local clock is inside the daytime injection window. */
export function isDaytimeWindow(now: Date): boolean {
  const hour = now.getHours()
  return hour >= DAY_START_HOUR && hour <= DAY_END_HOUR
}

/**
 * Pure: given a group's cron list, return the jobs whose latest run is newer
 * than `since`, plus the newest run timestamp seen. Separated from the RPC /
 * schedule side so the logic is unit-testable without a gateway.
 */
export function collectFreshCronDigests(
  jobs: RoutineJob[],
  since: number,
  now: number
): { fresh: RoutineJob[]; newest: number } {
  let newest = since
  const fresh: RoutineJob[] = []

  for (const job of Array.isArray(jobs) ? jobs : []) {
    const runMs = job?.last_run_at ? new Date(job.last_run_at).getTime() : Number.NaN
    if (!Number.isFinite(runMs)) {
      continue
    }

    if (runMs > newest) {
      newest = runMs
    }

    if (runMs > since && runMs <= now) {
      fresh.push(job)
    }
  }

  fresh.sort((a, b) => (new Date(b.last_run_at!).getTime() - (new Date(a.last_run_at!).getTime())))
  return { fresh, newest }
}

/** Build the short digest text that becomes the injected room entry. */
export function buildCronDigestText(jobs: RoutineJob[], now: number): string {
  const lines = jobs.slice(0, DIGEST_MAX_JOBS).map(job => {
    const name = (job?.name || '').replace(/^\[bot:[^\]]*\]\s*/i, '').trim() || 'job'
    const status = (job?.last_status || '').trim()
    const when = job?.last_run_at ? relativeAgo(new Date(job.last_run_at).getTime(), now) : ''
    const state = status ? ` — ${status}` : ''
    return `- ${name}${state} (${when})`
  })

  return `[cron digest] New results from the income lanes:\n${lines.join('\n')}`
}

/** Fetch the cron job list for one group member (bot). */
async function listMemberCronJobs(member: GroupMember): Promise<RoutineJob[]> {
  if (!member?.name || member.ghost || member.sourceMissing) {
    return []
  }

  try {
    const data = (await requestForBot(member, 'cron.manage', {
      action: 'list',
      include_disabled: true
    })) as { jobs?: RoutineJob[] }

    return Array.isArray(data?.jobs) ? data.jobs : []
  } catch {
    return []
  }
}

/**
 * Scan every group room that has members; for each, surface new cron results
 * and drive a round if (and only if) anything genuinely landed. Swallows every
 * failure so a single unreachable member can't stall the scheduler. Exported
 * only for tests — the scheduler wraps it in a timer.
 */
export async function heartbeatOnce(now = Date.now()): Promise<void> {
  const rooms = $groupChats.get()

  for (const [group, room] of Object.entries(rooms)) {
    const members = Array.isArray(room?.members) ? room.members : []
    const currentRoom = $groupChats.get()[group]

    // Never mutate a conversation mid-drive.
    if (!members.length || currentRoom?.running) {
      continue
    }

    const since = lastSurfacedAt[group] ?? NEVER_SURFACED
    const allJobs = (await Promise.all(members.map(member => listMemberCronJobs(member)))).flat()
    const { fresh, newest } = collectFreshCronDigests(allJobs, since, now)

    let text: string
    if (fresh.length && newest > since) {
      text = buildCronDigestText(fresh, now)
      lastSurfacedAt[group] = newest
    } else if (since === NEVER_SURFACED) {
      // One-shot proof so a quiet cron list still wakes the room after load.
      text =
        '[heartbeat proof] Scheduler is alive in this room. Next ticks only post when a lane has a new cron result.'
      lastSurfacedAt[group] = now
    } else {
      continue
    }

    const thread = mintGroupThreadId()

    appendGroupChatEntry(group, { kind: 'member', name: 'cron-heartbeat' }, text, thread)

    const updatedRoom = $groupChats.get()[group]
    if (updatedRoom?.running) {
      continue
    }

    // Drive one direct round (not via sendToGroupChat, so no user hold logic).
    void runGroupChatRounds(group, updatedRoom?.members || members, thread).catch(() => {
      updateGroupChat(group, (r) => {
        r.running = false
        return r
      })
    })
  }
}

/** Idempotent scheduler start — one interval, cleaned up via ctx.onDispose. */
export function startGroupHeartbeatScheduler(ctx: HeartbeatContext): void {
  let timer: ReturnType<typeof setInterval> | null = null
  let inflight: Promise<unknown> | null = null
  let disposed = false

  const run = async () => {
    if (disposed || inflight) {
      return
    }

    const now = new Date()
    if (!isDaytimeWindow(now)) {
      return
    }

    inflight = heartbeatOnce(now.getTime())
      .catch(() => undefined)
      .finally(() => {
        inflight = null
      })
  }

  const teardown = () => {
    disposed = true
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  if (typeof ctx.onDispose === 'function') {
    ctx.onDispose(teardown)
  }

  // First pass shortly after load, then every poll interval.
  void run()
  timer = setInterval(() => {
    void run()
  }, HEARTBEAT_POLL_MS)
}
