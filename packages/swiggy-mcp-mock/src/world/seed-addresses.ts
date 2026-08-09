import type { Address } from '../types.js';

/**
 * Saved addresses, sorted by last-order date as `get_addresses` promises.
 * Coordinates live here but are stripped from that tool's response.
 */
export const SEED_ADDRESSES: Address[] = [
  {
    id: 'addr_01HXYZHOME',
    label: 'Home',
    displayText: '221, Sobha Dewflower, 4th Block, Koramangala, Bengaluru 560034',
    area: 'Koramangala',
    city: 'Bengaluru',
    pincode: '560034',
    lat: 12.9352,
    lng: 77.6245,
    instamartServiceable: true,
    lastOrderedAt: Date.parse('2026-04-16T19:12:00.000Z'),
  },
  {
    id: 'addr_01HXYZWORK',
    label: 'Work',
    displayText: 'Prestige Tech Park, Marathahalli-Sarjapur Outer Ring Rd, Bengaluru 560103',
    area: 'Bellandur',
    city: 'Bengaluru',
    pincode: '560103',
    lat: 12.9279,
    lng: 77.6773,
    instamartServiceable: true,
    lastOrderedAt: Date.parse('2026-04-14T13:40:00.000Z'),
  },
  {
    id: 'addr_01HXYZAMMA',
    label: "Amma's",
    displayText: '14/3, Bhairavi Nilaya, 2nd Cross, Jayanagar 4th Block, Bengaluru 560011',
    area: 'Jayanagar',
    city: 'Bengaluru',
    pincode: '560011',
    lat: 12.9299,
    lng: 77.5826,
    instamartServiceable: true,
    lastOrderedAt: Date.parse('2026-04-09T08:05:00.000Z'),
  },
  {
    /** Deliberately outside Instamart's polygon — exercises the unserviceable path. */
    id: 'addr_01HXYZFARM',
    label: 'Farmhouse',
    displayText: 'Survey 88, Kanakapura Main Rd, Harohalli, Ramanagara 562112',
    area: 'Harohalli',
    city: 'Ramanagara',
    pincode: '562112',
    lat: 12.6338,
    lng: 77.4321,
    instamartServiceable: false,
    lastOrderedAt: Date.parse('2026-02-02T11:00:00.000Z'),
  },
];
