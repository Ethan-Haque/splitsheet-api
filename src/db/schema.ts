import { sql } from 'drizzle-orm'
import {
  bigserial,
  char,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { ItemsDb } from '../expense-extras.js'
import {
  CATEGORIES,
  MEMBER_ROLES,
  SETTLEMENT_STATUSES,
  SPLIT_MODES,
  TRIP_STATUSES,
} from '../constants.js'

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
}

export const tripStatusEnum = pgEnum('trip_status', TRIP_STATUSES)
export const expenseCategoryEnum = pgEnum('expense_category', CATEGORIES)
export const memberRoleEnum = pgEnum('member_role', MEMBER_ROLES)
export const splitModeEnum = pgEnum('split_mode', SPLIT_MODES)
export const settlementStatusEnum = pgEnum('settlement_status', SETTLEMENT_STATUSES)

export const users = pgTable(
  'users',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // Normalized to lowercase at the API boundary before insert/lookup.
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name').notNull(),
    // Null until the emailed link is followed; login refuses unverified accounts.
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    // Free text telling trip-mates how to pay this user (e.g. an e-Transfer address).
    payInfo: text('pay_info'),
    ...timestamps,
  },
  (t) => [uniqueIndex('users_email_unique').on(t.email)],
)

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tokenHash: text('token_hash').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('sessions_token_hash_unique').on(t.tokenHash),
    index('sessions_user_id_idx').on(t.userId),
  ],
)

export const emailTokenPurposeEnum = pgEnum('email_token_purpose', ['verify', 'reset'])

// Single-use links sent by email. Like sessions, only the token's SHA-256 is
// stored, so a database leak can't be replayed into account takeover.
export const emailTokens = pgTable(
  'email_tokens',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: emailTokenPurposeEnum('purpose').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('email_tokens_token_hash_unique').on(t.tokenHash),
    index('email_tokens_user_purpose_idx').on(t.userId, t.purpose),
  ],
)

// Mutual friendship stored once as an ordered pair (user_a < user_b), so a
// single unique index covers both directions. No request/accept step.
export const friendships = pgTable(
  'friendships',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userA: uuid('user_a')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    userB: uuid('user_b')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('friendships_pair_unique').on(t.userA, t.userB),
    index('friendships_user_b_idx').on(t.userB),
    check('friendships_ordered_pair', sql`${t.userA} < ${t.userB}`),
  ],
)

export const trips = pgTable(
  'trips',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    name: text('name').notNull(),
    location: text('location').notNull().default(''),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    currencyCode: text('currency_code').notNull().default('USD'),
    status: tripStatusEnum('status').notNull().default('upcoming'),
    coverIndex: smallint('cover_index').notNull().default(0),
    // Overall spending target in cents; null = no budget set.
    budgetCents: integer('budget_cents'),
    // Optional per-category caps as { category: cents }; null = none.
    categoryBudgets: jsonb('category_budgets').$type<Record<string, number>>(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    ...timestamps,
  },
  (t) => [
    check('trips_cover_index_range', sql`${t.coverIndex} BETWEEN 0 AND 5`),
    check('trips_budget_cents_positive', sql`${t.budgetCents} IS NULL OR ${t.budgetCents} > 0`),
  ],
)

export const tripMembers = pgTable(
  'trip_members',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    // Null = ghost member (no account yet); claimable through an invite.
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    color: smallint('color').notNull(),
    role: memberRoleEnum('role').notNull().default('editor'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('trip_members_trip_user_unique')
      .on(t.tripId, t.userId)
      .where(sql`${t.userId} IS NOT NULL`),
    index('trip_members_trip_id_idx').on(t.tripId),
    // Literal rather than PALETTE_SIZE: changing it requires a migration.
    check('trip_members_color_range', sql`${t.color} BETWEEN 1 AND 5`),
  ],
)

export const expenses = pgTable(
  'expenses',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    date: date('date', { mode: 'string' }).notNull(),
    description: text('description').notNull(),
    category: expenseCategoryEnum('category').notNull(),
    paidBy: uuid('paid_by')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'restrict' }),
    amountCents: integer('amount_cents').notNull(),
    splitMode: splitModeEnum('split_mode').notNull().default('equal'),
    // Path to an uploaded receipt image (/uploads/receipts/…); null if none.
    receiptUrl: text('receipt_url'),
    // The itemized bill the exact split was built from; display only.
    items: jsonb('items').$type<ItemsDb>(),
    // Set when the expense was paid in another currency: amount_cents is this
    // converted to the trip currency at fx_rate. Display only.
    originalAmountCents: integer('original_amount_cents'),
    originalCurrency: char('original_currency', { length: 3 }),
    fxRate: numeric('fx_rate', { precision: 18, scale: 8 }),
    ...timestamps,
  },
  (t) => [
    index('expenses_trip_date_idx').on(t.tripId, t.date),
    check('expenses_amount_positive', sql`${t.amountCents} > 0`),
    check(
      'expenses_original_all_or_none',
      sql`(${t.originalAmountCents} IS NULL AND ${t.originalCurrency} IS NULL AND ${t.fxRate} IS NULL) OR (${t.originalAmountCents} > 0 AND ${t.originalCurrency} IS NOT NULL AND ${t.fxRate} > 0)`,
    ),
  ],
)

export const expenseParticipants = pgTable(
  'expense_participants',
  {
    expenseId: uuid('expense_id')
      .notNull()
      .references(() => expenses.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'restrict' }),
    // Split weight ('shares' mode) / exact cents ('exact' mode); null for 'equal'.
    shareUnits: integer('share_units'),
    amountCents: integer('amount_cents'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.expenseId, t.memberId] }),
    check(
      'expense_participants_share_units_positive',
      sql`${t.shareUnits} IS NULL OR ${t.shareUnits} > 0`,
    ),
    check(
      'expense_participants_amount_positive',
      sql`${t.amountCents} IS NULL OR ${t.amountCents} > 0`,
    ),
  ],
)

export const charges = pgTable(
  'charges',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    fromMember: uuid('from_member')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'restrict' }),
    toMember: uuid('to_member')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'restrict' }),
    description: text('description').notNull(),
    amountCents: integer('amount_cents').notNull(),
    ...timestamps,
  },
  (t) => [
    index('charges_trip_id_idx').on(t.tripId),
    check('charges_amount_positive', sql`${t.amountCents} > 0`),
    check('charges_from_to_distinct', sql`${t.fromMember} <> ${t.toMember}`),
  ],
)

/** A recorded payment: `fromMember` paid `toMember` to settle up. */
export const settlements = pgTable(
  'settlements',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    fromMember: uuid('from_member')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'restrict' }),
    toMember: uuid('to_member')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'restrict' }),
    date: date('date', { mode: 'string' }).notNull(),
    note: text('note').notNull().default(''),
    amountCents: integer('amount_cents').notNull(),
    // Defaults to confirmed so rows from before confirmation existed, and
    // history snapshots without a status, keep counting as they always did.
    status: settlementStatusEnum('status').notNull().default('confirmed'),
    // The member who recorded it. No foreign key on purpose: history can
    // restore a payment whose recorder has since been removed from the trip.
    recordedBy: uuid('recorded_by'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('settlements_trip_id_idx').on(t.tripId),
    check('settlements_amount_positive', sql`${t.amountCents} > 0`),
    check('settlements_from_to_distinct', sql`${t.fromMember} <> ${t.toMember}`),
  ],
)

/**
 * Append-only feed of trip mutations. Actor and payload are denormalized
 * (names, cents) so entries still render after the referenced expense or
 * member is deleted. `type` is app-validated text, not a pg enum, so new
 * activity kinds don't need an ALTER TYPE migration.
 */
export const activityLog = pgTable(
  'activity_log',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    // Null for ghost-member actors and deleted accounts.
    actorUserId: uuid('actor_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    actorName: text('actor_name').notNull(),
    actorColor: smallint('actor_color'),
    type: text('type').notNull(),
    // Loose pointer to the mutated row; no FK so deletes keep their entry.
    refId: uuid('ref_id'),
    payload: jsonb('payload').notNull(),
    // Row-level before/after snapshots that make the entry revertible; null
    // for entries written before history existed.
    changes: jsonb('changes'),
    // Commit order within a trip (writers lock the trip row first), which
    // created_at can't give: it is the transaction start time.
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('activity_log_trip_created_idx').on(t.tripId, t.createdAt),
    index('activity_log_trip_seq_idx').on(t.tripId, t.seq),
  ],
)

/**
 * Comments on an expense. Author identity is denormalized (name, color) like
 * the activity log, so a thread still renders after the author's member row or
 * account is removed. `authorUserId` is kept as a loose pointer for the
 * author-or-owner delete check. Comments never affect balances.
 */
export const expenseComments = pgTable(
  'expense_comments',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    expenseId: uuid('expense_id')
      .notNull()
      .references(() => expenses.id, { onDelete: 'cascade' }),
    authorMemberId: uuid('author_member_id').references(() => tripMembers.id, {
      onDelete: 'set null',
    }),
    authorUserId: uuid('author_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    authorName: text('author_name').notNull(),
    authorColor: smallint('author_color').notNull(),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('expense_comments_expense_created_idx').on(t.expenseId, t.createdAt)],
)

export const tripInvites = pgTable(
  'trip_invites',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    code: text('code').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    // If set, the accepting user claims this ghost member row instead of
    // being added as a brand-new member.
    claimMemberId: uuid('claim_member_id').references(() => tripMembers.id, {
      onDelete: 'set null',
    }),
    // The role granted on accept. The app always sets it; the default only
    // covers codes minted before roles existed, which kept full edit rights.
    role: memberRoleEnum('role').notNull().default('editor'),
    // Where the link was emailed, if it was; resend goes back to the same address.
    email: text('email'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex('trip_invites_code_unique').on(t.code)],
)

/** A "you owe me" nudge, kept so one pair can't be nudged more than once a day. */
export const paymentReminders = pgTable(
  'payment_reminders',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    fromMember: uuid('from_member')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'cascade' }),
    toMember: uuid('to_member')
      .notNull()
      .references(() => tripMembers.id, { onDelete: 'cascade' }),
    amountCents: integer('amount_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('payment_reminders_pair_idx').on(t.tripId, t.fromMember, t.toMember, t.createdAt),
  ],
)

/**
 * Receipt scans sent to Google Cloud Vision, one row per calendar month (UTC,
 * 'YYYY-MM'). Vision's free tier is 1,000 units a month per billing account,
 * so the scan route stops at VISION_MONTHLY_CAP before a bill can start.
 */
export const receiptScanUsage = pgTable('receipt_scan_usage', {
  month: char('month', { length: 7 }).primaryKey(),
  count: integer('count').notNull().default(0),
})
