'use client'

import { useState, useEffect } from 'react'

export const LINEUPS_UNAVAILABLE_MESSAGE = 'Lineups unavailable right now'

export default function NFLRosterSection({ gameId }) {
  const [starters, setStarters] = useState(null)
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    async function fetchStarters() {
      try {
        setLoading(true)
        setUnavailable(false)
        const response = await fetch(`/api/nfl/roster?action=game-starters&gameId=${gameId}`)
        const data = await response.json()

        if (data?.starters && !isFullyUnavailable(data)) {
          setStarters(data.starters)
          setUnavailable(Boolean(data.unavailable || data.starters.unavailable))
        } else {
          setStarters(null)
          setUnavailable(true)
        }
      } catch (error) {
        console.error('Error fetching NFL starters:', error)
        setStarters(null)
        setUnavailable(true)
      } finally {
        setLoading(false)
      }
    }

    if (gameId) {
      fetchStarters()
    }
  }, [gameId])

  return (
    <NFLStartersPanel
      starters={starters}
      loading={loading}
      unavailable={unavailable}
    />
  )
}

function isFullyUnavailable(data) {
  if (data?.unavailable && !data?.starters) return true
  const starters = data?.starters
  if (!starters) return true
  return Boolean(starters.away?.unavailable && starters.home?.unavailable)
}

export function NFLStartersPanel({ starters, loading, unavailable = false }) {
  if (loading) {
    return (
      <LineupsCard subtitle="Key offensive players and depth chart positions">
        <div className="text-center text-slate-400">Loading starting lineups...</div>
      </LineupsCard>
    )
  }

  if (!starters || (unavailable && starters.away?.unavailable && starters.home?.unavailable)) {
    return (
      <LineupsCard subtitle="Live ESPN depth chart">
        <div className="text-center py-8">
          <p className="text-sm text-slate-300">{LINEUPS_UNAVAILABLE_MESSAGE}</p>
        </div>
      </LineupsCard>
    )
  }

  return (
    <LineupsCard subtitle="Live ESPN depth chart — starters only">
      <div className="grid md:grid-cols-2 gap-8">
        <TeamStartersColumn
          label="AWAY"
          teamName={starters.away?.team?.name}
          starters={starters.away?.starters}
          unavailable={Boolean(starters.away?.unavailable)}
        />
        <TeamStartersColumn
          label="HOME"
          teamName={starters.home?.team?.name}
          starters={starters.home?.starters}
          unavailable={Boolean(starters.home?.unavailable)}
        />
      </div>
    </LineupsCard>
  )
}

function LineupsCard({ subtitle, children }) {
  return (
    <div className="card">
      <div className="px-4 py-3 border-b border-white/[0.06]">
        <h2 className="text-[11px] font-semibold uppercase tracking-widest text-slate-500">Starting Lineups</h2>
        <p className="text-xs text-slate-500 mt-0.5">
          {subtitle}
        </p>
      </div>
      <div className="p-4">
        {children}
      </div>
    </div>
  )
}

function TeamStartersColumn({ label, teamName, starters, unavailable }) {
  return (
    <div>
      <h3 className="text-md font-semibold text-slate-100 mb-4 flex items-center">
        <span className="inline-flex items-center px-1.5 py-0.5 rounded-[3px] text-[10px] font-semibold uppercase tracking-wide bg-white/[0.05] text-slate-400 mr-2">{label}</span>
        {teamName}
      </h3>
      {unavailable ? (
        <div className="text-sm text-slate-300 py-6 text-center border border-white/[0.06] rounded-[4px] bg-surface">
          {LINEUPS_UNAVAILABLE_MESSAGE}
        </div>
      ) : (
        <div className="space-y-3">
          {(starters || []).map((player, index) => (
            <PlayerCard key={player.id || index} player={player} />
          ))}
          {(!starters || starters.length === 0) && (
            <div className="text-sm text-slate-300">{LINEUPS_UNAVAILABLE_MESSAGE}</div>
          )}
        </div>
      )}
    </div>
  )
}

export function PlayerCard({ player }) {
  const getPositionColor = (position) => {
    switch (position) {
      case 'QB': return 'bg-amber-500/10 text-amber-400 border-amber-500/20'
      case 'RB': return 'bg-green-500/10 text-green-400 border-green-500/20'
      case 'WR': case 'WR1': case 'WR2': case 'WR3': return 'bg-blue-500/10 text-blue-400 border-blue-500/20'
      case 'TE': case 'TE1': return 'bg-red-500/10 text-red-400 border-red-500/20'
      default: return 'bg-white/[0.05] text-slate-400 border-white/[0.06]'
    }
  }

  const injuryKey = String(player.injuryStatus || '').toLowerCase()
  const injured = Boolean(player.injured) || (injuryKey && injuryKey !== 'healthy')

  const getInjuryColor = (status) => {
    switch (status) {
      case 'healthy': return 'text-green-400'
      case 'questionable': return 'text-amber-400 bg-amber-500/10 border-amber-500/20'
      case 'doubtful': return 'text-amber-400 bg-amber-500/10 border-amber-500/20'
      case 'out': case 'ir': case 'pup': case 'nfi': case 'suspended':
        return 'text-red-400 bg-red-500/10 border-red-500/20'
      default: return 'text-slate-400 bg-white/[0.05] border-white/[0.06]'
    }
  }

  return (
    <div className={`flex items-center justify-between p-3 bg-surface hover:bg-elevated transition-colors duration-100 border rounded-[4px] ${
      injured ? 'border-red-500/30' : 'border-white/[0.06]'
    }`}>
      <div className="flex items-center space-x-3">
        <span className={`inline-flex items-center justify-center w-9 text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-[3px] border ${getPositionColor(player.position)}`}>
          {player.position}
        </span>
        <div>
          <div className="text-sm font-medium text-slate-100">
            {player.fullName}
            {player.jersey != null && player.jersey !== '' && (
              <span className="text-xs text-slate-500 ml-1 tabular-nums font-mono">#{player.jersey}</span>
            )}
          </div>
          {player.experience != null && player.experience !== '' && (
            <div className="text-xs text-slate-500">
              {player.experience} {player.experience === 1 ? 'year' : 'years'} exp.
            </div>
          )}
        </div>
      </div>
      {injured && (
        <span className={`text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-[3px] border ${getInjuryColor(injuryKey)}`}>
          {injuryKey.toUpperCase()}
        </span>
      )}
    </div>
  )
}
