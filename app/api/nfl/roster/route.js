// NFL Roster Management API
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { 
  fetchAndStoreNFLRosters, 
  getTeamRoster, 
  getGameStarters,
  getTeamInjuryReport 
} from '../../../../lib/nfl-roster.js'
import { isAuthorizedAdmin, unauthorized, serverError } from '../../../../lib/api-security.js'

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url)
    const action = searchParams.get('action')
    const teamId = searchParams.get('teamId')
    const gameId = searchParams.get('gameId')
    const season = searchParams.get('season') || '2025'
    
    switch (action) {
      case 'team-roster':
        if (!teamId) {
          return NextResponse.json({ error: 'teamId required' }, { status: 400 })
        }
        const roster = await getTeamRoster(teamId, season)
        return NextResponse.json({ roster })
        
      case 'game-starters':
        if (!gameId) {
          return NextResponse.json({ error: 'gameId required' }, { status: 400 })
        }
        const starters = await getGameStarters(gameId)
        if (!starters) {
          return NextResponse.json({
            starters: null,
            unavailable: true,
            error: 'Lineups unavailable right now',
          })
        }
        return NextResponse.json({
          starters,
          unavailable: Boolean(starters.unavailable),
        })
        
      case 'injury-report':
        if (!teamId) {
          return NextResponse.json({ error: 'teamId required' }, { status: 400 })
        }
        const injuries = await getTeamInjuryReport(teamId, season)
        return NextResponse.json({ injuries })
        
      default:
        return NextResponse.json({ 
          error: 'Invalid action. Use: team-roster, game-starters, injury-report' 
        }, { status: 400 })
    }
    
  } catch (error) {
    console.error('Error in NFL roster API:', error)
    return NextResponse.json(
      { error: 'Failed to process roster request' },
      { status: 500 }
    )
  }
}

export async function POST(request) {
  if (!isAuthorizedAdmin(request)) return unauthorized()
  try {
    console.log('🏈 Fetching and storing NFL rosters...')
    
    const result = await fetchAndStoreNFLRosters()
    
    if (result.success) {
      return NextResponse.json({
        message: 'NFL rosters updated successfully',
        playersAdded: result.playersAdded,
        rosterEntries: result.rosterEntries
      })
    } else {
      return NextResponse.json(
        { error: result.error },
        { status: 500 }
      )
    }
    
  } catch (error) {
    console.error('Error updating NFL rosters:', error)
    return serverError()
  }
}
