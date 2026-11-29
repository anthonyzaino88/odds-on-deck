/** Trimmed ESPN site.api NFL roster + depthcharts payloads for NYG (team 19). */

export const NYG_ESPN_TEAM_ID = '19'

export function nygRosterFixture() {
  return {
    status: 'success',
    season: { year: 2026, displayName: '2026' },
    team: { id: '19', abbreviation: 'NYG', displayName: 'New York Giants' },
    athletes: [
      {
        position: 'offense',
        items: [
          athlete({ id: '4433970', displayName: 'J.J. McCarthy', jersey: '9', position: 'QB', experience: 3 }),
          athlete({ id: '2969939', displayName: 'Jameis Winston', jersey: '19', position: 'QB', experience: 11 }),
          athlete({
            id: '4689114',
            displayName: 'Jaxson Dart',
            jersey: '6',
            position: 'QB',
            experience: 1,
            injuries: [injury('Injured Reserve', 'IR')],
          }),
          athlete({ id: '4696981', displayName: 'Cam Skattebo', jersey: '44', position: 'RB', experience: 1 }),
          athlete({ id: '4595348', displayName: 'Malik Nabers', jersey: '1', position: 'WR', experience: 2 }),
          athlete({ id: '4682648', displayName: 'Malachi Fields', jersey: '13', position: 'WR', experience: 1 }),
          athlete({ id: '4040655', displayName: 'Darnell Mooney', jersey: '15', position: 'WR', experience: 6 }),
          athlete({ id: '4361050', displayName: 'Isaiah Likely', jersey: '80', position: 'TE', experience: 4 }),
          athlete({
            id: '14881',
            displayName: 'Russell Wilson',
            jersey: '3',
            position: 'QB',
            experience: 13,
            status: { name: 'Active', abbreviation: 'Active' },
          }),
        ],
      },
      {
        position: 'defense',
        items: [
          athlete({
            id: '16837',
            displayName: 'Shelby Harris',
            jersey: '93',
            position: 'DE',
            injuries: [injury('Out', 'O')],
          }),
          athlete({ id: '2977670', displayName: 'Darius Alexander', jersey: '91', position: 'DT' }),
        ],
      },
      {
        position: 'specialTeam',
        items: [
          athlete({ id: '16728', displayName: 'Graham Gano', jersey: '9', position: 'K', experience: 16 }),
        ],
      },
    ],
  }
}

export function nygDepthChartFixture() {
  return {
    status: 'success',
    team: { id: '19', abbreviation: 'NYG', displayName: 'New York Giants' },
    depthchart: [
      {
        id: '15',
        name: 'Base 3-4 D',
        positions: {
          lde: {
            position: { abbreviation: 'LDE' },
            athletes: [
              depthAthlete('16837', 'Shelby Harris', [injury('Out', 'O')]),
              depthAthlete('4426542', 'Darius Alexander'),
            ],
          },
          nt: {
            position: { abbreviation: 'NT' },
            athletes: [depthAthlete('2977670', 'Dexter Lawrence II')],
          },
          rde: {
            position: { abbreviation: 'RDE' },
            athletes: [depthAthlete('3120348', 'Kayvon Thibodeaux')],
          },
          wlb: { position: { abbreviation: 'WLB' }, athletes: [depthAthlete('1', 'Outside Linebacker')] },
          lilb: { position: { abbreviation: 'LILB' }, athletes: [depthAthlete('2', 'Inside Linebacker')] },
          slb: { position: { abbreviation: 'SLB' }, athletes: [depthAthlete('3', 'Sam Linebacker')] },
          lcb: { position: { abbreviation: 'LCB' }, athletes: [depthAthlete('4', 'Left Corner')] },
          ss: { position: { abbreviation: 'SS' }, athletes: [depthAthlete('5', 'Strong Safety')] },
          fs: { position: { abbreviation: 'FS' }, athletes: [depthAthlete('6', 'Free Safety')] },
          rcb: { position: { abbreviation: 'RCB' }, athletes: [depthAthlete('7', 'Right Corner')] },
        },
      },
      {
        id: '18',
        name: 'Special Teams',
        positions: {
          pk: {
            position: { abbreviation: 'PK' },
            athletes: [depthAthlete('16728', 'Graham Gano')],
          },
        },
      },
      {
        id: '21',
        name: '3WR 1TE',
        positions: {
          wr1: {
            athletes: [
              depthAthlete('4595348', 'Malik Nabers'),
              depthAthlete('4692590', 'Jalin Hyatt'),
              depthAthlete('3123075', 'Braxton Berrios', [injury('Injured Reserve', 'IR')]),
            ],
          },
          wr2: { athletes: [depthAthlete('4682648', 'Malachi Fields')] },
          wr3: { athletes: [depthAthlete('4040655', 'Darnell Mooney')] },
          qb: {
            athletes: [
              depthAthlete('4433970', 'J.J. McCarthy'),
              depthAthlete('2969939', 'Jameis Winston'),
              depthAthlete('4689114', 'Jaxson Dart', [injury('Injured Reserve', 'IR')]),
            ],
          },
          te: { athletes: [depthAthlete('4361050', 'Isaiah Likely'), depthAthlete('4429148', 'Theo Johnson')] },
          rb: {
            athletes: [
              depthAthlete('4696981', 'Cam Skattebo'),
              depthAthlete('4040761', 'Devin Singletary'),
              depthAthlete('4360516', 'Tyrone Tracy Jr.', [injury('Injured Reserve', 'IR')]),
            ],
          },
        },
      },
    ],
  }
}

function athlete({ id, displayName, jersey, position, experience, injuries = [], status }) {
  return {
    id,
    displayName,
    jersey,
    position: { abbreviation: position },
    experience: typeof experience === 'number' ? { years: experience } : undefined,
    injuries,
    status: status || { name: 'Active', abbreviation: 'Active' },
  }
}

function depthAthlete(id, displayName, injuries = []) {
  return { id, displayName, injuries }
}

function injury(status, abbreviation) {
  return {
    status,
    type: { abbreviation, description: status, name: `INJURY_STATUS_${abbreviation}` },
  }
}
