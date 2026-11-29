#!/usr/bin/env node

/**
 * Populate NFL Rosters from ESPN API
 *
 * WARNING: fetchAndStoreNFLRosters('2025') writes NFLRosterEntry with season
 * hardcoded to 2025 and depthOrder: 1 for every Active player. Do NOT run
 * this as-is. Game-details starters now come from live ESPN
 * (lib/nfl-live-starters.js) and never read this table. A current-season
 * refresh with real depth order needs a dry run and owner approval.
 */

import { config } from 'dotenv'

// Load environment variables FIRST before importing anything that uses them
config({ path: '.env.local' })

// Now import after env vars are loaded
const { fetchAndStoreNFLRosters } = await import('../lib/nfl-roster.js')

async function main() {
  try {
    console.log('🏈 Starting NFL roster population...')
    const result = await fetchAndStoreNFLRosters('2025')
    
    if (result.success) {
      console.log('✅ Success!')
      console.log(`   Players added: ${result.playersAdded || 0}`)
      console.log(`   Roster entries: ${result.rosterEntries || 0}`)
      console.log(`   Teams processed: ${result.teamsProcessed || 0}`)
    } else {
      console.error('❌ Failed:', result.error || result.message)
      process.exit(1)
    }
  } catch (error) {
    console.error('❌ Error:', error.message)
    process.exit(1)
  }
}

main()

