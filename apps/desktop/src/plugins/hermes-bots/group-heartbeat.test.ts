/**
 * group-heartbeat — the room's autopilot trigger.
 *
 * The only production-visible behavior is the drive: a timer surfaces genuine
 * cron results and calls `runGroupChatRounds` directly (never `sendToGroupChat`,
 * which would clear user holds / badge the room as needing the user). These
 * tests cover the decision logic (which jobs are "new", the digest shape, the
 * daytime gate) and the drive contract (only inject when the room isn't running).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { $groupChats } from './group-chat'
import {
  buildCronDigestText,
  collectFreshCronDigests,
  isDaytimeWindow
} from './group-heartbeat'
import type { GroupChat, GroupMember, RoutineJob } from './types'

// The plugin module graph reaches deep into the desktop app via the SDK
// (session-view, React, etc.). Stub the SDK once at module load — `host` is
// never exercised by these tests and `atom` is the nanostores atom the group
// store is built on. Mirrors the sibling plugin test harnesses.
vi.mock('@hermes/plugin-sdk', async () => {
  const { atom } = await import('nanostores')
  return {
    atom,
    host: {
      request: vi.fn(),
      state: {
        connectionId: { get: () => 'local' },
        profile: { get: () => 'default' }
      }
    },
    queryClient: { invalidateQueries: vi.fn() },
    useQuery: vi.fn(),
    useValue: vi.fn()
  }
})

const NOW = new Date('2026-08-30T12:00:00Z').getTime()

function member(name: string, overrides: Partial<GroupMember> = {}): GroupMember {
  return { name, ...overrides } as GroupMember
}

function job(partial: Partial<RoutineJob> = {}): RoutineJob {
  return { job_id: 'j', ...partial } as RoutineJob
}

describe('isDaytimeWindow', () => {
  it('is true inside 8am–8pm local', () => {
    expect(isDaytimeWindow(new Date(2026, 7, 30, 13))).toBe(true)
  })

  it('is false at 3am', () => {
    expect(isDaytimeWindow(new Date(2026, 7, 30, 3))).toBe(false)
  })

  it('is false at 11pm', () => {
    expect(isDaytimeWindow(new Date(2026, 7, 30, 23))).toBe(false)
  })
})

describe('collectFreshCronDigests', () => {
  it('returns only jobs run after `since`, sorted newest-first, and the newest run', () => {
    const jobs = [
      job({ name: '[bot:a] morning', last_run_at: new Date(NOW - 3600_000).toISOString() }),
      job({ name: '[bot:b] midday', last_run_at: new Date(NOW - 600_000).toISOString() }),
      job({ name: '[bot:c] stale', last_run_at: new Date(NOW - 86400_000).toISOString() })
    ]

    const since = NOW - 7200_000
    const { fresh, newest } = collectFreshCronDigests(jobs, since, NOW)

    expect(fresh.map(j => j.name)).toEqual(['[bot:b] midday', '[bot:a] morning'])
    expect(newest).toBe(new Date(NOW - 600_000).getTime())
  })

  it('drops jobs with no timestamp and jobs newer than `now`', () => {
    const jobs = [
      job({ name: 'no-run' }),
      job({ name: 'future', last_run_at: new Date(NOW + 10_000).toISOString() })
    ]

    const { fresh } = collectFreshCronDigests(jobs, 0, NOW)
    expect(fresh).toEqual([])
  })

  it('returns empty when nothing is newer than the watermark', () => {
    const jobs = [job({ name: 'old', last_run_at: new Date(NOW - 30 * 86400_000).toISOString() })]
    const { fresh, newest } = collectFreshCronDigests(jobs, NOW, NOW)
    expect(fresh).toEqual([])
    expect(newest).toBe(NOW)
  })
})

describe('buildCronDigestText', () => {
  it('produces a digest with names, statuses, and relative times', () => {
    const jobs = [
      job({
        name: '[bot:builder] product-lane',
        last_run_at: new Date(NOW - 120_000).toISOString(),
        last_status: 'ok'
      }),
      job({
        name: 'income-board',
        last_run_at: new Date(NOW - 3600_000).toISOString(),
        last_status: 'ok'
      })
    ]

    const text = buildCronDigestText(jobs, NOW)
    expect(text).toContain('product-lane — ok (2m ago)')
    expect(text).toContain('income-board — ok (1h ago)')
    expect(text).not.toContain('[bot:builder]')
  })
})

describe('heartbeatOnce drive contract', () => {
  beforeEach(() => {
    $groupChats.set({})
    vi.resetModules()
  })

  it('appends a member-authored digest and drives one direct round', async () => {
    const runGroupChatRounds = vi.fn(async () => undefined)

    vi.doMock('./group-rounds', () => ({ runGroupChatRounds }))
    vi.doMock('./routing', () => ({
      requestForBot: vi.fn(async (bot: Partial<GroupMember>) => ({
        jobs: [
          {
            job_id: 'j1',
            name: `[bot:${bot?.name}] report`,
            last_run_at: new Date(NOW - 60_000).toISOString(),
            last_status: 'ok'
          }
        ]
      }))
    }))

    // Import the store from the SAME module graph as the heartbeat module — a
    // post-resetModules dynamic import creates a fresh `$groupChats` atom.
    const [{ heartbeatOnce }, { $groupChats: freshStore }] = await Promise.all([
      import('./group-heartbeat'),
      import('./group-chat')
    ])

    freshStore.set({
      Room: {
        log: [],
        members: [member('b')],
        running: false
      } as unknown as GroupChat
    })

    await heartbeatOnce(NOW)

    const room = freshStore.get()['Room']
    expect(room.log.length).toBe(1)
    expect(room.log[0].from.kind).toBe('member')
    expect(room.log[0].from.name).toBe('cron-heartbeat')
    expect(room.log[0].text).toContain('[cron digest]')
    expect(runGroupChatRounds).toHaveBeenCalledTimes(1)
  })

  it('does not drive when the room is already running', async () => {
    const runGroupChatRounds = vi.fn(async () => undefined)

    vi.doMock('./group-rounds', () => ({ runGroupChatRounds }))
    vi.doMock('./routing', () => ({
      requestForBot: vi.fn(async () => ({
        jobs: [
          {
            job_id: 'j1',
            name: 'report',
            last_run_at: new Date(NOW - 60_000).toISOString(),
            last_status: 'ok'
          }
        ]
      }))
    }))

    const [{ heartbeatOnce }, { $groupChats: freshStore }] = await Promise.all([
      import('./group-heartbeat'),
      import('./group-chat')
    ])

    freshStore.set({
      Room: {
        log: [],
        members: [member('b')],
        running: true
      } as unknown as GroupChat
    })

    await heartbeatOnce(NOW)

    expect(runGroupChatRounds).not.toHaveBeenCalled()
    // Nothing appended while a drive is in flight either.
    expect(freshStore.get()['Room'].log.length).toBe(0)
  })

  it('does nothing when no cron job is fresh', async () => {
    const runGroupChatRounds = vi.fn(async () => undefined)

    vi.doMock('./group-rounds', () => ({ runGroupChatRounds }))
    vi.doMock('./routing', () => ({
      requestForBot: vi.fn(async () => ({ jobs: [] }))
    }))

    const [{ heartbeatOnce }, { $groupChats: freshStore }] = await Promise.all([
      import('./group-heartbeat'),
      import('./group-chat')
    ])

    freshStore.set({
      Room: {
        log: [],
        members: [member('b')],
        running: false
      } as unknown as GroupChat
    })

    await heartbeatOnce(NOW)

    expect(runGroupChatRounds).not.toHaveBeenCalled()
    expect(freshStore.get()['Room'].log.length).toBe(0)
  })
})
