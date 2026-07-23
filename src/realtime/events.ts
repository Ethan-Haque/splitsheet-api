import type {
  ChargeJson,
  CommentJson,
  ExpenseJson,
  PersonJson,
  SettlementJson,
  TripJson,
} from '../serialize.js'

/**
 * Events pushed to clients over GET /api/events (SSE). Payloads reuse the
 * canonical REST JSON shapes so clients can apply them idempotently.
 * Kept in sync with the frontend's `lib/realtime-events.ts`.
 */

/** What a viewer is editing: an expense row, or nothing. */
export type EditingState = {
  /** Expense id, or 'new' while composing a not-yet-created expense. */
  expenseId: string
  /** The field the editor's cursor is currently in. */
  field: string
  /** Every field touched so far, so remote rows can render the whole draft. */
  drafts: Record<string, string>
} | null

export type ViewerJson = {
  clientId: string
  userId: string
  name: string
  editing: EditingState
}

/**
 * `origin` is the X-Client-Id of the client whose request caused the event;
 * that client already applied the change from its own REST response and
 * drops the echo.
 */
export type ServerEvent =
  | { type: 'hello'; clientId: string }
  | { type: 'expense:upsert'; tripId: string; origin: string | null; expenses: ExpenseJson[] }
  | { type: 'expense:delete'; tripId: string; origin: string | null; expenseId: string }
  | { type: 'charge:upsert'; tripId: string; origin: string | null; charge: ChargeJson }
  | { type: 'charge:delete'; tripId: string; origin: string | null; chargeId: string }
  | { type: 'settlement:upsert'; tripId: string; origin: string | null; settlement: SettlementJson }
  | { type: 'settlement:delete'; tripId: string; origin: string | null; settlementId: string }
  | { type: 'comment:upsert'; tripId: string; origin: string | null; comment: CommentJson }
  | {
      type: 'comment:delete'
      tripId: string
      origin: string | null
      expenseId: string
      commentId: string
    }
  | { type: 'member:upsert'; tripId: string; origin: string | null; person: PersonJson }
  | {
      type: 'member:delete'
      tripId: string
      origin: string | null
      memberId: string
      /** Account id of the removed member, so that user can drop the trip. */
      userId: string | null
    }
  /** Full trip replacement: trip PATCH, invite accept, new-membership delivery. */
  | { type: 'trip:snapshot'; tripId: string; origin: string | null; trip: TripJson }
  | { type: 'trip:delete'; tripId: string; origin: string | null }
  /** Full snapshot of a trip's viewers (self included), sent to all members. */
  | { type: 'presence'; tripId: string; viewers: ViewerJson[] }
