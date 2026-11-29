/** Trimmed ESPN site.api NFL roster + depthcharts payloads for IND (team 11). */

export const IND_ESPN_TEAM_ID = '11'

export function indRosterFixture() {
  return {
    status: 'success',
    season: { year: 2026, displayName: '2026' },
    team: { id: '11', abbreviation: 'IND', displayName: 'Indianapolis Colts' },
    athletes: [
      {
        position: 'offense',
        items: [
          athlete({ id: '4429085', displayName: 'Anthony Richardson Sr.', jersey: '5', position: 'QB', experience: 3 }),
          athlete({ id: '4426515', displayName: 'Riley Leonard', jersey: '15', position: 'QB', experience: 1 }),
          athlete({ id: '2566045', displayName: 'Jonathan Taylor', jersey: '28', position: 'RB', experience: 6 }),
          athlete({ id: '16737', displayName: 'Laquon Treadwell', jersey: '13', position: 'WR', experience: 10 }),
          athlete({ id: '4430802', displayName: 'Deion Burks', jersey: '82', position: 'WR', experience: 1 }),
          athlete({ id: '4258194', displayName: 'Anthony Gould', jersey: '6', position: 'WR', experience: 2 }),
          athlete({ id: '4430871', displayName: 'Tyler Warren', jersey: '85', position: 'TE', experience: 2 }),
        ],
      },
      {
        position: 'specialTeam',
        items: [
          athlete({ id: '4683548', displayName: 'Spencer Shrader', jersey: '3', position: 'K', experience: 2 }),
        ],
      },
    ],
  }
}

export function indDepthChartFixture() {
  return {
    status: 'success',
    team: { id: '11', abbreviation: 'IND', displayName: 'Indianapolis Colts' },
    depthchart: [
      {
        id: '16',
        name: 'Base 4-3 D',
        positions: {
          lde: { position: { abbreviation: 'LDE' }, athletes: [depthAthlete('10', 'Left End')] },
          ldt: { position: { abbreviation: 'LDT' }, athletes: [depthAthlete('11', 'Left Tackle')] },
          rdt: { position: { abbreviation: 'RDT' }, athletes: [depthAthlete('12', 'Right Tackle')] },
          rde: { position: { abbreviation: 'RDE' }, athletes: [depthAthlete('13', 'Right End')] },
          mlb: { position: { abbreviation: 'MLB' }, athletes: [depthAthlete('14', 'Middle Linebacker')] },
          lcb: { position: { abbreviation: 'LCB' }, athletes: [depthAthlete('15', 'Left Corner')] },
          ss: { position: { abbreviation: 'SS' }, athletes: [depthAthlete('16', 'Strong Safety')] },
          fs: { position: { abbreviation: 'FS' }, athletes: [depthAthlete('17', 'Free Safety')] },
          rcb: { position: { abbreviation: 'RCB' }, athletes: [depthAthlete('18', 'Right Corner')] },
        },
      },
      {
        id: '18',
        name: 'Special Teams',
        positions: {
          pk: { position: { abbreviation: 'PK' }, athletes: [depthAthlete('4683548', 'Spencer Shrader')] },
        },
      },
      {
        id: '21',
        name: '3WR 1TE',
        positions: {
          wr1: { athletes: [depthAthlete('16737', 'Laquon Treadwell')] },
          wr2: { athletes: [depthAthlete('4430802', 'Deion Burks')] },
          wr3: { athletes: [depthAthlete('4258194', 'Anthony Gould')] },
          qb: {
            athletes: [
              depthAthlete('4429085', 'Anthony Richardson Sr.'),
              depthAthlete('4426515', 'Riley Leonard'),
              depthAthlete('16718', 'Shane Buechele'),
            ],
          },
          te: {
            athletes: [
              depthAthlete('4430871', 'Tyler Warren'),
              depthAthlete('4036133', 'Will Mallory', [injury('Out', 'O')]),
            ],
          },
          rb: { athletes: [depthAthlete('2566045', 'Jonathan Taylor')] },
        },
      },
    ],
  }
}

function athlete({ id, displayName, jersey, position, experience, injuries = [] }) {
  return {
    id,
    displayName,
    jersey,
    position: { abbreviation: position },
    experience: typeof experience === 'number' ? { years: experience } : undefined,
    injuries,
    status: { name: 'Active', abbreviation: 'Active' },
  }
}

function depthAthlete(id, displayName, injuries = []) {
  return { id, displayName, injuries }
}

function injury(status, abbreviation) {
  return {
    status,
    type: { abbreviation, description: status },
  }
}
