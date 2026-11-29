#!/usr/bin/env node
// Populate NFL rosters from ESPN API
//
// WARNING: fetchAndStoreNFLRosters('2025') writes NFLRosterEntry with season
// hardcoded to 2025 and depthOrder: 1 for every Active player. Do NOT run
// this as-is. Game-details starters now come from live ESPN
// (lib/nfl-live-starters.js) and never read this table. A current-season
// refresh with real depth order needs a dry run and owner approval.

import { config } from 'dotenv'
config({ path: '.env.local' })

const { fetchAndStoreNFLRosters } = await import('../lib/nfl-roster.js')

async function populateRosters() {
  try {
    console.log('🏈 Populating NFL rosters...\n')
    
    const result = await fetchAndStoreNFLRosters('2025')
    
    if (result.success) {
      console.log(`\n✅ Successfully populated NFL rosters!`)
      console.log(`   - Players added: ${result.playersAdded || 0}`)
      console.log(`   - Roster entries: ${result.rosterEntries || 0}`)
      console.log(`   - Teams processed: ${result.teamsProcessed || 0}`)
    } else {
      console.error(`\n❌ Failed to populate rosters: ${result.error || result.message}`)
      process.exit(1)
    }
  } catch (error) {
    console.error('❌ Error:', error)
    process.exit(1)
  }
}

populateRosters()

