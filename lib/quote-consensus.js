/**
 * Median / best quote selection shared by close capture and entry ladders.
 * Even-count median uses CLOSE_QUOTE_BOOK_ORDER among the two middle books.
 * Does not call The Odds API.
 */

import { toDecimalOdds } from './odds-units.js'

/** Deterministic book order for consensus ties (not highest price). */
export const CLOSE_QUOTE_BOOK_ORDER = Object.freeze([
  'pinnacle',
  'circa',
  'circa sports',
  'fanduel',
  'draftkings',
  'betmgm',
  'caesars',
  'betrivers',
  'fanatics',
])

function bookRank(book) {
  const key = String(book || '').toLowerCase().trim()
  const index = CLOSE_QUOTE_BOOK_ORDER.indexOf(key)
  return index === -1 ? CLOSE_QUOTE_BOOK_ORDER.length : index
}

export function compareClosingQuotesDeterministic(a, b) {
  const aDec = toDecimalOdds(a?.odds)
  const bDec = toDecimalOdds(b?.odds)
  const aRank = aDec == null ? Number.POSITIVE_INFINITY : aDec
  const bRank = bDec == null ? Number.POSITIVE_INFINITY : bDec
  if (aRank !== bRank) return aRank - bRank
  const rank = bookRank(a?.book) - bookRank(b?.book)
  if (rank) return rank
  return String(a?.book || '').localeCompare(String(b?.book || ''))
}

/** Median quote. Even count: book-order among the two middles. */
export function consensusClosingQuote(quotes) {
  const usable = (quotes || []).filter((quote) => toDecimalOdds(quote?.odds) != null)
  if (!usable.length) return null
  const sorted = [...usable].sort(compareClosingQuotesDeterministic)
  const mid = Math.floor((sorted.length - 1) / 2)
  if (sorted.length % 2 === 1) return sorted[mid]
  const pair = [sorted[mid], sorted[mid + 1]].sort((a, b) => {
    const rank = bookRank(a?.book) - bookRank(b?.book)
    if (rank) return rank
    return String(a?.book || '').localeCompare(String(b?.book || ''))
  })
  return pair[0]
}

/** Highest decimal on the quote set. */
export function bestClosingQuote(quotes) {
  const usable = (quotes || []).filter((quote) => toDecimalOdds(quote?.odds) != null)
  if (!usable.length) return null
  return usable.reduce((winner, quote) => {
    const dec = toDecimalOdds(quote.odds)
    const bestDec = toDecimalOdds(winner.odds)
    if (dec > bestDec) return quote
    if (dec === bestDec) {
      const rank = bookRank(quote.book) - bookRank(winner.book)
      if (rank < 0) return quote
      if (rank === 0 && String(quote.book || '').localeCompare(String(winner.book || '')) < 0) {
        return quote
      }
    }
    return winner
  })
}

export function uniqueQuoteBooks(quotes) {
  const books = new Set((quotes || []).map((quote) => quote?.book).filter(Boolean))
  return books.size
}
