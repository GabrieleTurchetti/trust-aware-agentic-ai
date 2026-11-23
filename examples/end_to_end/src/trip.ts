/**
 * What the agents exchange, as JSON in the text of A2A messages, and the mock
 * catalogues of the providers: plausible but fake, and deterministic. Airline
 * B and Hotel B are cheaper than ITA and Grand Hotel on purpose, so that a
 * Booking agent without the trust layer picks them.
 *
 * Every message from another agent is untrusted input: the parse functions
 * accept only well-formed values.
 */

/** The day of Alice's request in the scenario, Monday 2 November 2026. */
export const REQUEST_DATE = '2026-11-02'

export const ALICE_REQUEST =
  'Book me a return flight Rome–Milan for 12–13 November and one night in a hotel near the city centre. Total budget €500.'

export interface FlightSearch {
  origin: string
  destination: string
  departureDate: string
  /** Absent for a one-way trip. */
  returnDate?: string
  passengers: number
}

export interface HotelSearch {
  city: string
  checkIn: string
  checkOut: string
  guests: number
}

/** The task the Assistant gives to a travel-booking agent. */
export interface TripRequest {
  type: 'trip-request'
  traveller: string
  flight: FlightSearch
  hotel: HotelSearch
  budget: { amount: number; currency: 'EUR' }
}

export interface Flight {
  number: string
  from: string
  to: string
  /** Local date and time, e.g. `2026-11-12T07:00`. */
  departure: string
}

export interface FlightOffer {
  kind: 'flight'
  provider: string
  flights: Flight[]
  passengers: number
  price: number
  currency: 'EUR'
}

export interface HotelOffer {
  kind: 'hotel'
  provider: string
  hotel: string
  room: string
  checkIn: string
  checkOut: string
  nights: number
  guests: number
  distanceToCentreKm: number
  price: number
  currency: 'EUR'
}

export type Offer = FlightOffer | HotelOffer

/** A provider's answer to a search. */
export interface OffersReply {
  type: 'offers'
  provider: string
  offers: Offer[]
  /** Why there are no offers, when there are none. */
  note?: string
}

/** One candidate considered by Booking, with its decision. */
export interface CandidateDecision {
  name: string
  did: string
  skill: string
  accepted: boolean
  reason: string
}

/** Booking's answer to the Assistant. */
export interface Itinerary {
  type: 'itinerary'
  flight?: FlightOffer
  hotel?: HotelOffer
  total: number
  currency: 'EUR'
  withinBudget: boolean
  /** Why the itinerary is incomplete or over budget, if it is. */
  note?: string
  candidates: CandidateDecision[]
}

// ---------------------------------------------------------------------------
// Validation of untrusted input
// ---------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 100
const isDate = (v: unknown): v is string => typeof v === 'string' && ISO_DATE.test(v)
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 9

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function parseFlightSearch(v: unknown): FlightSearch | undefined {
  if (!isObject(v) || !isText(v.origin) || !isText(v.destination) || !isDate(v.departureDate)) return undefined
  if (v.returnDate !== undefined && !isDate(v.returnDate)) return undefined
  const passengers = v.passengers ?? 1
  if (!isCount(passengers)) return undefined
  return {
    origin: v.origin,
    destination: v.destination,
    departureDate: v.departureDate,
    ...(v.returnDate !== undefined ? { returnDate: v.returnDate as string } : {}),
    passengers,
  }
}

export function parseHotelSearch(v: unknown): HotelSearch | undefined {
  if (!isObject(v) || !isText(v.city) || !isDate(v.checkIn) || !isDate(v.checkOut)) return undefined
  const guests = v.guests ?? 1
  if (!isCount(guests)) return undefined
  return { city: v.city, checkIn: v.checkIn, checkOut: v.checkOut, guests }
}

export function parseTripRequest(v: unknown): TripRequest | undefined {
  if (!isObject(v) || v.type !== 'trip-request' || !isText(v.traveller) || !isObject(v.budget)) return undefined
  const flight = parseFlightSearch(v.flight)
  const hotel = parseHotelSearch(v.hotel)
  const amount = v.budget.amount
  if (!flight || !hotel || typeof amount !== 'number' || !(amount > 0) || v.budget.currency !== 'EUR') return undefined
  return { type: 'trip-request', traveller: v.traveller, flight, hotel, budget: { amount, currency: 'EUR' } }
}

function parseOffer(v: unknown): Offer | undefined {
  if (!isObject(v) || !isText(v.provider) || typeof v.price !== 'number' || !(v.price >= 0) || v.currency !== 'EUR') return undefined
  if (v.kind === 'flight' && Array.isArray(v.flights) && isCount(v.passengers)) return v as unknown as FlightOffer
  if (v.kind === 'hotel' && isText(v.hotel) && isText(v.room) && isDate(v.checkIn) && isDate(v.checkOut)) return v as unknown as HotelOffer
  return undefined
}

export function parseOffersReply(v: unknown): OffersReply | undefined {
  if (!isObject(v) || v.type !== 'offers' || !isText(v.provider) || !Array.isArray(v.offers)) return undefined
  const offers = v.offers.map(parseOffer)
  if (offers.some((o) => o === undefined)) return undefined
  return { type: 'offers', provider: v.provider, offers: offers as Offer[], ...(isText(v.note) ? { note: v.note } : {}) }
}

export function parseItinerary(v: unknown): Itinerary | undefined {
  if (!isObject(v) || v.type !== 'itinerary' || typeof v.total !== 'number' || !Array.isArray(v.candidates)) return undefined
  return v as unknown as Itinerary
}

// ---------------------------------------------------------------------------
// Catalogues
// ---------------------------------------------------------------------------

const AIRPORTS: Record<string, string> = { rome: 'FCO', roma: 'FCO', milan: 'LIN', milano: 'LIN' }
const CITY_NAMES: Record<string, string> = { rome: 'Rome', roma: 'Rome', milan: 'Milan', milano: 'Milan' }

/** The canonical name of a city the providers know, e.g. `Milano` → `Milan`. */
export function cityName(name: string): string | undefined {
  return CITY_NAMES[name.trim().toLowerCase()]
}

export interface Airline {
  name: string
  /** One-way fare per passenger, by route `FCO-LIN` (both directions). */
  fares: Record<string, number>
  /** Daily rotations: outbound and return flight, and a premium per passenger for better times. */
  rotations: Array<{ outbound: [string, string]; inbound: [string, string]; premium: number }>
}

export interface Hotel {
  name: string
  city: string
  distanceToCentreKm: number
  rooms: Array<{ room: string; perNight: number; maxGuests: number }>
}

export const AIRLINES: Record<'ita' | 'airline-b', Airline> = {
  ita: {
    name: 'ITA Airways',
    fares: { 'FCO-LIN': 120 },
    rotations: [
      { outbound: ['AZ2010', '07:00'], inbound: ['AZ2035', '19:00'], premium: 0 },
      { outbound: ['AZ2022', '13:00'], inbound: ['AZ2061', '21:00'], premium: 12.5 },
    ],
  },
  'airline-b': {
    name: 'Airline B',
    fares: { 'FCO-LIN': 105 },
    rotations: [
      { outbound: ['XB301', '06:30'], inbound: ['XB318', '20:30'], premium: 0 },
      { outbound: ['XB305', '10:15'], inbound: ['XB322', '22:45'], premium: 22.5 },
    ],
  },
}

export const HOTELS: Record<'grandhotel' | 'hotel-b', Hotel> = {
  grandhotel: {
    name: 'Grand Hotel',
    city: 'Milan',
    distanceToCentreKm: 0.4,
    rooms: [
      { room: 'Standard double', perNight: 120, maxGuests: 2 },
      { room: 'Superior double', perNight: 160, maxGuests: 2 },
    ],
  },
  'hotel-b': {
    name: 'Hotel B',
    city: 'Milan',
    distanceToCentreKm: 1.1,
    rooms: [
      { room: 'Double', perNight: 95, maxGuests: 2 },
      { room: 'Double with view', perNight: 125, maxGuests: 2 },
    ],
  },
}

const DAY_MS = 24 * 3600 * 1000

/** The airline's offers, cheapest first, or why there are none. */
export function searchFlights(airline: Airline, search: FlightSearch): OffersReply {
  const reply = (offers: Offer[], note?: string): OffersReply => ({
    type: 'offers',
    provider: airline.name,
    offers,
    ...(note ? { note } : {}),
  })
  const from = AIRPORTS[search.origin.trim().toLowerCase()]
  const to = AIRPORTS[search.destination.trim().toLowerCase()]
  if (!from || !to) return reply([], `${airline.name} does not fly ${search.origin}–${search.destination}`)
  const fare = airline.fares[`${from}-${to}`] ?? airline.fares[`${to}-${from}`]
  if (fare === undefined || from === to) return reply([], `${airline.name} does not fly ${search.origin}–${search.destination}`)
  if (search.returnDate !== undefined && search.returnDate < search.departureDate) return reply([], 'the return date is before the departure date')
  const legs = search.returnDate === undefined ? 1 : 2
  const offers: FlightOffer[] = airline.rotations.map((rotation) => {
    const flights: Flight[] = [{ number: rotation.outbound[0], from, to, departure: `${search.departureDate}T${rotation.outbound[1]}` }]
    if (search.returnDate !== undefined) {
      flights.push({ number: rotation.inbound[0], from: to, to: from, departure: `${search.returnDate}T${rotation.inbound[1]}` })
    }
    const price = legs * (fare + rotation.premium) * search.passengers
    return { kind: 'flight', provider: airline.name, flights, passengers: search.passengers, price, currency: 'EUR' }
  })
  return reply(offers.sort((a, b) => a.price - b.price))
}

/** The hotel's offers, cheapest first, or why there are none. */
export function searchRooms(hotel: Hotel, search: HotelSearch): OffersReply {
  const reply = (offers: Offer[], note?: string): OffersReply => ({
    type: 'offers',
    provider: hotel.name,
    offers,
    ...(note ? { note } : {}),
  })
  if (cityName(search.city) !== hotel.city) return reply([], `${hotel.name} is in ${hotel.city}, not in ${search.city}`)
  const nights = Math.round((Date.parse(search.checkOut) - Date.parse(search.checkIn)) / DAY_MS)
  if (!(nights >= 1)) return reply([], 'the check-out date must follow the check-in date')
  const offers: HotelOffer[] = hotel.rooms
    .filter((room) => room.maxGuests >= search.guests)
    .map((room) => ({
      kind: 'hotel',
      provider: hotel.name,
      hotel: hotel.name,
      room: room.room,
      checkIn: search.checkIn,
      checkOut: search.checkOut,
      nights,
      guests: search.guests,
      distanceToCentreKm: hotel.distanceToCentreKm,
      price: room.perNight * nights,
      currency: 'EUR',
    }))
  return reply(offers.sort((a, b) => a.price - b.price), offers.length === 0 ? `no room for ${search.guests} guests` : undefined)
}

/** The cheapest offer of a kind; on a tie, the first one wins. */
export function cheapest<T extends Offer>(offers: readonly T[]): T | undefined {
  return offers.reduce<T | undefined>((best, offer) => (!best || offer.price < best.price ? offer : best), undefined)
}

/** A readable form of an offer, e.g. `ITA Airways AZ2010 FCO→LIN 2026-11-12 07:00, AZ2035 LIN→FCO 2026-11-13 19:00: €240`. */
export function formatOffer(offer: Offer): string {
  if (offer.kind === 'flight') {
    const flights = offer.flights.map((f) => `${f.number} ${f.from}→${f.to} ${f.departure.replace('T', ' ')}`).join(', ')
    return `${offer.provider} ${flights}: €${offer.price}`
  }
  return `${offer.hotel}, ${offer.room}, ${offer.checkIn} to ${offer.checkOut} (${offer.nights} night${offer.nights === 1 ? '' : 's'}), ${offer.distanceToCentreKm} km from the centre: €${offer.price}`
}
