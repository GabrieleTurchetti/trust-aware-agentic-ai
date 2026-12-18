/**
 * What an agent booked, in its data folder: each booking with the task and
 * the caller that made it, the approval (D0′) it was made under, if any, and
 * whether it was cancelled.
 *
 * An approval pins one booking: its id (the hash of the D0′) is the key of
 * the booking, and a second request under it is refused, naming the booking
 * already made. A request is refused rather than answered again, since the
 * server reserves its amount before the agent runs: the refusal fails the
 * task and releases it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Money } from 'trust-aware-agentic-ai'

export interface StoredBooking {
  bookingRef: string
  offerId: string
  price: Money
  refundable: boolean
  /** The task it was booked in, and the DID of the caller that booked it (with the trust layer). */
  taskId?: string
  caller?: string
  /** The hash of the approval (D0′) it was booked under. */
  approval?: string
  status: 'confirmed' | 'cancelled'
}

export class BookingStore {
  private readonly bookings: Record<string, StoredBooking> = {}

  /** Keeps the bookings in `file`, or in memory without one. */
  constructor(private readonly file?: string) {
    if (file && existsSync(file)) Object.assign(this.bookings, (JSON.parse(readFileSync(file, 'utf8')) as { bookings?: Record<string, StoredBooking> }).bookings)
  }

  byRef(bookingRef: string): StoredBooking | undefined {
    return Object.hasOwn(this.bookings, bookingRef) ? this.bookings[bookingRef] : undefined
  }

  /** The booking made under an approval, if any. */
  byApproval(approval: string): StoredBooking | undefined {
    return Object.values(this.bookings).find((b) => b.approval === approval)
  }

  add(booking: StoredBooking): void {
    this.bookings[booking.bookingRef] = { ...booking }
    this.save()
  }

  cancel(bookingRef: string): void {
    const booking = this.byRef(bookingRef)
    if (!booking) throw new Error(`unknown booking ${bookingRef}`)
    booking.status = 'cancelled'
    this.save()
  }

  private save(): void {
    if (!this.file) return
    mkdirSync(path.dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify({ bookings: this.bookings }, null, 2) + '\n')
  }
}
