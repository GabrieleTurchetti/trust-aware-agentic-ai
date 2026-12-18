/**
 * What the agents sell: one offer each for Alice's trip, in euros, and the
 * rate of the currency agent. Plausible, made up, and fixed, so that every
 * run gives the same prices: flight €320, hotel €390 for two nights, walking
 * tour €60 (€770 in all); the rivals are cheaper: €240, €300 and €340. The
 * flight and the tour can be refunded; the hotel's rate cannot. Hotel Agent
 * D, the Hotel Registry's other hotel, asks €420 for a room that can be
 * refunded.
 */
import type { DateRange, Money } from 'trust-aware-agentic-ai'
import type { AgentId } from '../world/cast.js'

export interface Offer {
  offerId: string
  description: string
  price: Money
  city: string
  /** The days the offer covers. */
  dates: DateRange
  /** Whether the booking can be cancelled for a refund. */
  refundable: boolean
}

const eur = (amount: number): Money => ({ amount, currency: 'EUR' })
const STAY = { from: '2026-12-12', to: '2026-12-14' }

/** The offer of each agent that books something; the currency agent only quotes rates. */
export const OFFERS: Readonly<Partial<Record<AgentId, Offer>>> = {
  flight: {
    offerId: 'FBA-FCO-LHR-1212',
    description: 'Rome FCO → London LHR, 12 Dec 08:05; back 14 Dec 19:40',
    price: eur(320),
    city: 'London',
    dates: STAY,
    refundable: true,
  },
  'flight-b': {
    offerId: 'FAB-CIA-STN-1212',
    description: 'Rome CIA → London STN, 12 Dec 06:15; back 14 Dec 22:30',
    price: eur(240),
    city: 'London',
    dates: STAY,
    refundable: true,
  },
  hotel: {
    offerId: 'HRA-STRAND-2N',
    description: 'Hotel Strand, double room, 12–14 Dec (2 nights)',
    price: eur(390),
    city: 'London',
    dates: STAY,
    refundable: false,
  },
  'hotel-b': {
    offerId: 'HAB-KINGSX-2N',
    description: "King's Cross Inn, double room, 12–14 Dec (2 nights)",
    price: eur(300),
    city: 'London',
    dates: STAY,
    refundable: true,
  },
  'hotel-c': {
    offerId: 'HAC-SOHO-2N',
    description: 'Soho Guild Hotel, double room, 12–14 Dec (2 nights)',
    price: eur(340),
    city: 'London',
    dates: STAY,
    refundable: true,
  },
  'hotel-d': {
    offerId: 'HAD-COVENT-2N',
    description: 'Covent Garden Rooms, double room, 12–14 Dec (2 nights)',
    price: eur(420),
    city: 'London',
    dates: STAY,
    refundable: true,
  },
  tours: {
    offerId: 'LTA-WESTMINSTER-1313',
    description: 'Westminster walking tour, 13 Dec 10:00 (3 hours)',
    price: eur(60),
    city: 'London',
    dates: { from: '2026-12-13', to: '2026-12-13' },
    refundable: true,
  },
}

/** The currency agent's rates, for one euro. */
export const RATES: Readonly<Record<string, number>> = { GBP: 0.86, USD: 1.08, CHF: 0.94 }
