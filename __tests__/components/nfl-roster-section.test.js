/**
 * @jest-environment node
 */
import { renderToStaticMarkup } from 'react-dom/server'
import {
  LINEUPS_UNAVAILABLE_MESSAGE,
  NFLStartersPanel,
  PlayerCard,
} from '../../components/NFLRosterSection.js'

describe('NFL starting lineups panel', () => {
  test('shows Lineups unavailable right now when ESPN is down', () => {
    const html = renderToStaticMarkup(
      <NFLStartersPanel starters={null} loading={false} unavailable />,
    )
    expect(html).toContain(LINEUPS_UNAVAILABLE_MESSAGE)
    expect(html).not.toContain('Russell Wilson')
    expect(html).not.toContain('No starter data available')
  })

  test('renders depth-chart starters and flags injured players', () => {
    const html = renderToStaticMarkup(
      <NFLStartersPanel
        loading={false}
        starters={{
          unavailable: false,
          away: {
            team: { name: 'New York Giants' },
            unavailable: false,
            starters: [
              { id: 'espn-4433970', fullName: 'J.J. McCarthy', position: 'QB', jersey: 9, injuryStatus: 'healthy' },
              { id: 'espn-16837', fullName: 'Shelby Harris', position: 'LDE', jersey: 93, injuryStatus: 'out', injured: true },
            ],
          },
          home: {
            team: { name: 'Indianapolis Colts' },
            unavailable: false,
            starters: [
              { id: 'espn-4429085', fullName: 'Anthony Richardson Sr.', position: 'QB', jersey: 5, injuryStatus: 'healthy' },
            ],
          },
        }}
      />,
    )
    expect(html).toContain('J.J. McCarthy')
    expect(html).toContain('#9')
    expect(html).toContain('Anthony Richardson Sr.')
    expect(html).toContain('Shelby Harris')
    expect(html).toContain('OUT')
    expect(html).not.toContain('Jameis Winston')
  })

  test('PlayerCard marks IR/Out clearly', () => {
    const html = renderToStaticMarkup(
      <PlayerCard
        player={{ fullName: 'Jaxson Dart', position: 'QB', jersey: 6, injuryStatus: 'ir', injured: true }}
      />,
    )
    expect(html).toContain('IR')
    expect(html).toContain('border-red-500/30')
  })
})
