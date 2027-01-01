/**
 * Re-map an already-mapped Odds API event when its Game row's start
 * differs from the event by more than ODDS_EVENT_REMAP_DRIFT_MS.
 * planEventRemap is pure; applyEventRemap does the two Game writes.
 */

import {
  ODDS_EVENT_REMAP_DRIFT_MS,
  eventStartDriftMs,
  pickUnmappedOddsGame,
  shouldRemapEvent,
} from './live-odds-landing.js'
import { parseStoredGameDate } from './score-updater.js'

export function etDateKey(value) {
  const parsed = value instanceof Date ? value : parseStoredGameDate(value)
  if (!parsed || Number.isNaN(parsed.getTime())) return null
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(parsed)
}

/** Same-teams rows sharing an ET calendar date with `game` (doubleheader twins). */
export function doubleheaderTwins(game, siblings) {
  const key = etDateKey(game?.date)
  if (!key) return []
  return (siblings || []).filter((g) => g?.id !== game?.id && etDateKey(g?.date) === key)
}

/**
 * @returns {{ action: 'none'|'keep'|'skip_doubleheader'|'remap', target?: object, driftMs: number|null }}
 */
export function planEventRemap({ mapped, siblings = [], eventTime, isReclaimable = null } = {}) {
  const driftMs = eventStartDriftMs(mapped, eventTime)
  if (!shouldRemapEvent(mapped, eventTime)) return { action: 'none', driftMs }
  const others = (siblings || []).filter((g) => g?.id !== mapped?.id)
  // Doubleheaders: ESPN and the Odds API often disagree on game-2 start
  // times by hours; moving events between twins is riskier than keeping.
  if (doubleheaderTwins(mapped, others).length > 0) return { action: 'skip_doubleheader', driftMs }
  const target = pickUnmappedOddsGame(others, eventTime, { windowMs: ODDS_EVENT_REMAP_DRIFT_MS, isReclaimable })
  if (!target) return { action: 'keep', driftMs }
  if (doubleheaderTwins(target, others).length > 0) return { action: 'skip_doubleheader', driftMs }
  return { action: 'remap', target, driftMs }
}

function updatedIds(result) {
  return Array.isArray(result?.data) ? result.data : []
}

/**
 * Set oddsApiEventId on `gameId`, then clear that id from every other
 * Game row — including rows outside the current slate. Game.oddsApiEventId
 * is not unique, so a leftover reversed rematch (DAL@NYG Sept vs NYG@DAL
 * Jan) would otherwise keep sharing the event.
 * Set first so a failure never leaves the event mapped nowhere.
 * `.select('id')` is required: PostgREST returns empty data without it.
 * @returns {Promise<{ ok: boolean, state: string, error?: any, cleared: object[] }>}
 */
async function setEventIdThenClearOthers(supabase, { gameId, eventId }) {
  const set = await supabase.from('Game').update({ oddsApiEventId: eventId }).eq('id', gameId).select('id')
  if (set.error) {
    return { ok: false, state: 'unchanged', error: set.error, cleared: [] }
  }
  if (updatedIds(set).length === 0) {
    return {
      ok: false,
      state: 'unchanged',
      error: { message: `target row ${gameId} not found` },
      cleared: [],
    }
  }
  const clear = await supabase
    .from('Game')
    .update({ oddsApiEventId: null })
    .eq('oddsApiEventId', eventId)
    .neq('id', gameId)
    .select('id')
  if (clear.error) {
    return { ok: false, state: 'both_mapped', error: clear.error, cleared: [] }
  }
  return { ok: true, state: 'claimed', error: null, cleared: updatedIds(clear) }
}

export async function claimExclusiveOddsEventId(supabase, { gameId, eventId }, logger = console) {
  const tag = `${String(eventId).substring(0, 8)}... ${gameId}`
  const result = await setEventIdThenClearOthers(supabase, { gameId, eventId })
  if (!result.ok && result.state === 'unchanged') {
    logger.error?.(`    ❌ Claim ${tag} failed before any change: ${result.error?.message}`)
  } else if (!result.ok && result.state === 'both_mapped') {
    logger.error?.(`    🚨 HALF-DONE CLAIM ${tag}: row set but other rows NOT cleared (${result.error?.message}). Shared event id remains — clear other Game.oddsApiEventId by hand.`)
  }
  return result
}

/**
 * Set the event on the new row FIRST, then clear it from every other row
 * (not only `fromId`), so a failure never leaves the event mapped nowhere
 * and a leftover out-of-slate rematch cannot keep the id.
 * @returns {Promise<{ ok: boolean, state: string, error?: any, cleared: object[] }>}
 */
export async function applyEventRemap(supabase, { fromId, toId, eventId }, logger = console) {
  const tag = `${String(eventId).substring(0, 8)}... ${fromId} -> ${toId}`
  const result = await setEventIdThenClearOthers(supabase, { gameId: toId, eventId })
  if (!result.ok && result.state === 'unchanged') {
    logger.error?.(`    ❌ Re-map ${tag} failed before any change: ${result.error?.message}`)
    return { ok: false, state: 'unchanged', error: result.error, cleared: [] }
  }
  if (!result.ok && result.state === 'both_mapped') {
    logger.error?.(`    🚨 HALF-DONE RE-MAP ${tag}: new row set but old row NOT cleared (${result.error?.message}). Both rows carry the event — clear ${fromId}.oddsApiEventId by hand.`)
    return { ok: false, state: 'both_mapped', error: result.error, cleared: [] }
  }
  return { ok: true, state: 'remapped', cleared: result.cleared }
}

/**
 * Props cache may be consulted only when not forced fresh and the game's
 * event mapping did not change in this run (its cached props would belong
 * to a different event).
 */
export function shouldCheckPropsCache({ ignoreCache = false, ourGameId = null, changedGameIds = null } = {}) {
  if (ignoreCache) return false
  if (!ourGameId) return false
  if (changedGameIds && changedGameIds.has(ourGameId)) return false
  return true
}
