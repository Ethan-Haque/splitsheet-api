import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { centsToDollars, type MemberRole, type SettlementStatus } from './constants.js'
import type { Tx } from './db/index.js'
import {
  charges,
  expenseParticipants,
  expenses,
  settlements,
  tripInvites,
  tripMembers,
  trips,
} from './db/schema.js'
import { ApiError } from './errors.js'
import { itemsToJson, originalToJson, type ItemsDb } from './expense-extras.js'

/**
 * Revision history. Every logged mutation stores the rows it touched as
 * before/after snapshots (in storage units: cents, ids). Undoing an entry, or
 * restoring to a point, computes a target state per row and writes it back,
 * keeping row ids so everything that referenced them lines up again.
 */

export type TripSnap = {
  name: string
  location: string
  startDate: string
  endDate: string
  currencyCode: string
  status: (typeof trips.$inferSelect)['status']
  coverIndex: number
  budgetCents: number | null
  categoryBudgets: Record<string, number> | null
}

export type ParticipantSnap = {
  memberId: string
  shareUnits: number | null
  amountCents: number | null
}

export type ExpenseSnap = {
  date: string
  description: string
  category: (typeof expenses.$inferSelect)['category']
  paidBy: string
  amountCents: number
  splitMode: (typeof expenses.$inferSelect)['splitMode']
  receiptUrl: string | null
  /** Absent in snaps recorded before itemized and converted expenses existed. */
  items?: ItemsDb | null
  originalAmountCents?: number | null
  originalCurrency?: string | null
  fxRate?: string | null
  createdAt: string
  participants: ParticipantSnap[]
}

export type ChargeSnap = {
  fromMember: string
  toMember: string
  description: string
  amountCents: number
  createdAt: string
}

export type SettlementSnap = {
  fromMember: string
  toMember: string
  date: string
  note: string
  amountCents: number
  // Optional: snapshots taken before payment confirmation existed lack them,
  // and restoring one falls back to the column defaults (confirmed).
  status?: SettlementStatus
  recordedBy?: string | null
  confirmedAt?: string | null
  createdAt: string
}

export type MemberSnap = {
  userId: string | null
  name: string
  color: number
  role: MemberRole
  createdAt: string
}

type SnapOf = {
  trip: TripSnap
  expense: ExpenseSnap
  charge: ChargeSnap
  settlement: SettlementSnap
  member: MemberSnap
}

export type Entity = keyof SnapOf

/** One row's transition. A null `before` is an insert, a null `after` a delete. */
export type RowChange = {
  [E in Entity]: { entity: E; id: string; before: SnapOf[E] | null; after: SnapOf[E] | null }
}[Entity]

export function rowChange<E extends Entity>(
  entity: E,
  id: string,
  before: SnapOf[E] | null,
  after: SnapOf[E] | null,
): RowChange {
  return { entity, id, before, after } as RowChange
}

export function tripSnap(row: typeof trips.$inferSelect): TripSnap {
  return {
    name: row.name,
    location: row.location,
    startDate: row.startDate,
    endDate: row.endDate,
    currencyCode: row.currencyCode,
    status: row.status,
    coverIndex: row.coverIndex,
    budgetCents: row.budgetCents,
    categoryBudgets: row.categoryBudgets ?? null,
  }
}

export function expenseSnap(
  row: typeof expenses.$inferSelect,
  participants: ParticipantSnap[],
): ExpenseSnap {
  return {
    date: row.date,
    description: row.description,
    category: row.category,
    paidBy: row.paidBy,
    amountCents: row.amountCents,
    splitMode: row.splitMode,
    receiptUrl: row.receiptUrl,
    items: row.items,
    originalAmountCents: row.originalAmountCents,
    originalCurrency: row.originalCurrency,
    fxRate: row.fxRate,
    createdAt: row.createdAt.toISOString(),
    participants: participants.map((p) => ({
      memberId: p.memberId,
      shareUnits: p.shareUnits,
      amountCents: p.amountCents,
    })),
  }
}

export function chargeSnap(row: typeof charges.$inferSelect): ChargeSnap {
  return {
    fromMember: row.fromMember,
    toMember: row.toMember,
    description: row.description,
    amountCents: row.amountCents,
    createdAt: row.createdAt.toISOString(),
  }
}

export function settlementSnap(row: typeof settlements.$inferSelect): SettlementSnap {
  return {
    fromMember: row.fromMember,
    toMember: row.toMember,
    date: row.date,
    note: row.note,
    amountCents: row.amountCents,
    status: row.status,
    recordedBy: row.recordedBy,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }
}

export function memberSnap(row: typeof tripMembers.$inferSelect): MemberSnap {
  return {
    userId: row.userId,
    name: row.name,
    color: row.color,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
  }
}

/**
 * Insert values for an expense's participants. Participants are read back in
 * created_at order, and the one timestamp a multi-row insert would share
 * leaves that order to chance, so each row gets its own.
 */
export function participantValues(expenseId: string, rows: ParticipantSnap[]) {
  const base = Date.now()
  return rows.map((p, i) => ({
    expenseId,
    memberId: p.memberId,
    shareUnits: p.shareUnits,
    amountCents: p.amountCents,
    createdAt: new Date(base + i),
  }))
}

/**
 * Serializes a trip's writers. Every mutating transaction calls this first,
 * so snapshots read inside it are current and activity `seq` order matches
 * commit order.
 */
export async function lockTrip(tx: Tx, tripId: string): Promise<void> {
  await tx.select({ id: trips.id }).from(trips).where(eq(trips.id, tripId)).for('update')
}

export async function loadExpenseSnap(
  tx: Tx,
  tripId: string,
  id: string,
): Promise<ExpenseSnap | null> {
  const [row] = await tx
    .select()
    .from(expenses)
    .where(and(eq(expenses.id, id), eq(expenses.tripId, tripId)))
  if (!row) return null
  const participants = await tx
    .select()
    .from(expenseParticipants)
    .where(eq(expenseParticipants.expenseId, id))
    .orderBy(asc(expenseParticipants.createdAt))
  return expenseSnap(row, participants)
}

/** The row's current snapshot, or null if it doesn't exist in this trip. */
export async function loadSnap<E extends Entity>(
  tx: Tx,
  tripId: string,
  entity: E,
  id: string,
): Promise<SnapOf[E] | null>
export async function loadSnap(
  tx: Tx,
  tripId: string,
  entity: Entity,
  id: string,
): Promise<SnapOf[Entity] | null> {
  switch (entity) {
    case 'trip': {
      const [row] = await tx.select().from(trips).where(eq(trips.id, tripId))
      return row ? tripSnap(row) : null
    }
    case 'expense':
      return loadExpenseSnap(tx, tripId, id)
    case 'charge': {
      const [row] = await tx
        .select()
        .from(charges)
        .where(and(eq(charges.id, id), eq(charges.tripId, tripId)))
      return row ? chargeSnap(row) : null
    }
    case 'settlement': {
      const [row] = await tx
        .select()
        .from(settlements)
        .where(and(eq(settlements.id, id), eq(settlements.tripId, tripId)))
      return row ? settlementSnap(row) : null
    }
    case 'member': {
      const [row] = await tx
        .select()
        .from(tripMembers)
        .where(and(eq(tripMembers.id, id), eq(tripMembers.tripId, tripId)))
      return row ? memberSnap(row) : null
    }
  }
}

/** True when every row ended where it started: a save that changed nothing. */
export function isNoop(changes: RowChange[]): boolean {
  return changes.length > 0 && changes.every((c) => sameSnap(c.before, c.after))
}

/** Key-order-independent equality; participant order is not significant. */
function sameSnap(a: SnapOf[Entity] | null, b: SnapOf[Entity] | null): boolean {
  return canonical(a) === canonical(b)
}

function canonical(snap: SnapOf[Entity] | null): string {
  if (snap === null) return 'null'
  // Settlement snapshots from before payment confirmation carry no status;
  // they mean exactly what the migration's defaults mean, so compare as such.
  if ('fromMember' in snap && 'date' in snap) {
    snap = { status: 'confirmed', recordedBy: null, confirmedAt: null, ...snap }
  }
  const normalized =
    'participants' in snap
      ? {
          ...snap,
          participants: [...snap.participants].sort((x, y) => x.memberId.localeCompare(y.memberId)),
        }
      : snap
  return JSON.stringify(sortKeys(normalized))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    )
  }
  return value
}

/** A row the history engine will set to `target`; `expected` is checked first when set. */
type PlannedRow = {
  entity: Entity
  id: string
  target: SnapOf[Entity] | null
  expected?: SnapOf[Entity] | null
}

/**
 * Plan for undoing one entry: each row goes back to its first `before`, and
 * must still look like its last `after` or the undo would clobber later work.
 */
export function planRevert(changes: RowChange[]): PlannedRow[] {
  const rows = new Map<string, PlannedRow>()
  for (const c of changes) {
    const key = `${c.entity}:${c.id}`
    const row = rows.get(key)
    if (row) row.expected = c.after
    else rows.set(key, { entity: c.entity, id: c.id, target: c.before, expected: c.after })
  }
  return [...rows.values()]
}

/**
 * Plan for restoring to a point: `entries` are every change after it, newest
 * first. Each row ends at the `before` of its oldest change in the range.
 */
export function planRestore(entries: RowChange[][]): PlannedRow[] {
  const rows = new Map<string, PlannedRow>()
  for (const changes of entries) {
    for (const c of [...changes].reverse()) {
      rows.set(`${c.entity}:${c.id}`, { entity: c.entity, id: c.id, target: c.before })
    }
  }
  return [...rows.values()]
}

/**
 * Who belongs to a sheet is not history's call: rows of linked accounts are
 * never touched, so a rollback can't remove someone or change their role. A
 * removed account comes back only as a placeholder, and only if restored
 * money rows need it (see applyPlan), so the numbers add up without
 * re-admitting the person.
 */
function applyAccessRule(
  row: PlannedRow,
  current: SnapOf[Entity] | null,
): SnapOf[Entity] | null | 'skip' | { revive: MemberSnap } {
  if (row.entity !== 'member') return row.target
  const cur = current as MemberSnap | null
  const target = row.target as MemberSnap | null
  if (cur?.userId) return 'skip'
  if (target?.userId) return { revive: { ...target, userId: null, role: 'editor' } }
  return target
}

function referencedMembers(snap: SnapOf[Entity] | null): string[] {
  if (!snap) return []
  if ('paidBy' in snap) return [snap.paidBy, ...snap.participants.map((p) => p.memberId)]
  if ('fromMember' in snap) return [snap.fromMember, snap.toMember]
  return []
}

/** Delete money rows, then members appear, then the trip, then money rows, then members go. */
const WRITE_ORDER: { entity: Entity; deletes: boolean }[] = [
  { entity: 'expense', deletes: true },
  { entity: 'charge', deletes: true },
  { entity: 'settlement', deletes: true },
  { entity: 'member', deletes: false },
  { entity: 'trip', deletes: false },
  { entity: 'expense', deletes: false },
  { entity: 'charge', deletes: false },
  { entity: 'settlement', deletes: false },
  { entity: 'member', deletes: true },
]

/**
 * Applies a plan inside the caller's transaction (which must hold `lockTrip`)
 * and returns the net changes made, ready to log as their own entry so the
 * undo can itself be undone. Throws 409 if a checked row moved on since.
 */
export async function applyPlan(tx: Tx, tripId: string, plan: PlannedRow[]): Promise<RowChange[]> {
  type Write = {
    entity: Entity
    id: string
    current: SnapOf[Entity] | null
    target: SnapOf[Entity] | null
  }
  const writes: Write[] = []
  const revivals: Write[] = []
  for (const row of plan) {
    const current = await loadSnap(tx, tripId, row.entity, row.id)
    const rule = applyAccessRule(row, current)
    if (rule === 'skip') continue
    if (rule && 'revive' in rule) {
      revivals.push({ entity: 'member', id: row.id, current, target: rule.revive })
      continue
    }
    const target = rule
    if (row.expected !== undefined && !sameSnap(current, row.expected)) {
      throw new ApiError(
        409,
        'This change was edited again later, so it can’t be undone on its own',
        { history: 'changed_since' },
      )
    }
    if (sameSnap(current, target)) continue
    writes.push({ entity: row.entity, id: row.id, current, target })
  }
  const needed = new Set(writes.flatMap((w) => referencedMembers(w.target)))
  writes.push(...revivals.filter((r) => needed.has(r.id)))

  try {
    for (const step of WRITE_ORDER) {
      for (const w of writes) {
        if (w.entity !== step.entity || (w.target === null) !== step.deletes) continue
        await writeRow(tx, tripId, w.entity, w.id, w.current, w.target)
      }
    }
  } catch (err) {
    // A placeholder that a row outside the plan still points at.
    if (hasCode(err, '23503')) {
      throw new ApiError(409, 'Someone this change added is still used by other entries', {
        history: 'changed_since',
      })
    }
    throw err
  }
  return writes.map(
    (w) => ({ entity: w.entity, id: w.id, before: w.current, after: w.target }) as RowChange,
  )
}

function hasCode(err: unknown, code: string): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    if ((e as { code?: string }).code === code) return true
  }
  return false
}

async function writeRow(
  tx: Tx,
  tripId: string,
  entity: Entity,
  id: string,
  current: SnapOf[Entity] | null,
  target: SnapOf[Entity] | null,
): Promise<void> {
  switch (entity) {
    case 'trip': {
      if (!target) return
      const t = target as TripSnap
      await tx.update(trips).set(t).where(eq(trips.id, tripId))
      return
    }
    case 'expense': {
      if (!target) {
        await tx.delete(expenses).where(eq(expenses.id, id))
        return
      }
      const { participants, createdAt, ...snapFields } = target as ExpenseSnap
      // Older snaps lack the optional columns; restoring one clears them.
      const fields = {
        ...snapFields,
        items: snapFields.items ?? null,
        originalAmountCents: snapFields.originalAmountCents ?? null,
        originalCurrency: snapFields.originalCurrency ?? null,
        fxRate: snapFields.fxRate ?? null,
      }
      if (current) {
        await tx.update(expenses).set(fields).where(eq(expenses.id, id))
        await tx.delete(expenseParticipants).where(eq(expenseParticipants.expenseId, id))
      } else {
        await tx.insert(expenses).values({ id, tripId, ...fields, createdAt: new Date(createdAt) })
      }
      await tx.insert(expenseParticipants).values(participantValues(id, participants))
      return
    }
    case 'charge': {
      if (!target) {
        await tx.delete(charges).where(eq(charges.id, id))
        return
      }
      const { createdAt, ...fields } = target as ChargeSnap
      if (current) await tx.update(charges).set(fields).where(eq(charges.id, id))
      else
        await tx.insert(charges).values({ id, tripId, ...fields, createdAt: new Date(createdAt) })
      return
    }
    case 'settlement': {
      if (!target) {
        await tx.delete(settlements).where(eq(settlements.id, id))
        return
      }
      const { createdAt, confirmedAt, ...rest } = target as SettlementSnap
      const fields = {
        ...rest,
        ...(confirmedAt !== undefined
          ? { confirmedAt: confirmedAt === null ? null : new Date(confirmedAt) }
          : {}),
      }
      if (current) await tx.update(settlements).set(fields).where(eq(settlements.id, id))
      else {
        await tx
          .insert(settlements)
          .values({ id, tripId, ...fields, createdAt: new Date(createdAt) })
      }
      return
    }
    case 'member': {
      if (!target) {
        // As on member removal: a claim link must not outlive its ghost.
        await tx
          .update(tripInvites)
          .set({ revokedAt: new Date() })
          .where(and(eq(tripInvites.claimMemberId, id), isNull(tripInvites.revokedAt)))
        await tx.delete(tripMembers).where(eq(tripMembers.id, id))
        return
      }
      const { createdAt, ...fields } = target as MemberSnap
      if (current) await tx.update(tripMembers).set(fields).where(eq(tripMembers.id, id))
      else {
        await tx
          .insert(tripMembers)
          .values({ id, tripId, ...fields, createdAt: new Date(createdAt) })
      }
      return
    }
  }
}

/** Entry types whose changes only concern access, so undoing them alone would do nothing. */
const NOT_REVERTIBLE = new Set(['trip.created', 'member.joined', 'member.role_changed'])

export function isRevertible(type: string, changes: RowChange[] | null): boolean {
  return !!changes && changes.length > 0 && !NOT_REVERTIBLE.has(type)
}

/** Receipt paths any snapshot points at, so trip delete can collect them. */
export function receiptUrlsIn(changes: RowChange[] | null): string[] {
  if (!changes) return []
  return changes.flatMap((c) =>
    c.entity === 'expense'
      ? [c.before?.receiptUrl, c.after?.receiptUrl].filter((u): u is string => !!u)
      : [],
  )
}

/** Member ids a page of changes mentions, for resolving names. */
export function memberIdsIn(changes: RowChange[]): string[] {
  const ids = new Set<string>()
  for (const c of changes) {
    if (c.entity === 'member') ids.add(c.id)
    for (const snap of [c.before, c.after]) {
      if (!snap) continue
      if ('paidBy' in snap) {
        ids.add(snap.paidBy)
        for (const p of snap.participants) ids.add(p.memberId)
      }
      if ('fromMember' in snap) {
        ids.add(snap.fromMember)
        ids.add(snap.toMember)
      }
    }
  }
  return [...ids]
}

/** Current names for `ids`; removed members fall back to their snapshots. */
export async function memberNames(
  tx: Tx,
  tripId: string,
  ids: string[],
  changes: RowChange[],
): Promise<Record<string, string>> {
  const names: Record<string, string> = {}
  for (const c of changes) {
    if (c.entity === 'member') names[c.id] = (c.after ?? c.before)?.name ?? names[c.id] ?? ''
  }
  if (ids.length > 0) {
    const rows = await tx
      .select({ id: tripMembers.id, name: tripMembers.name })
      .from(tripMembers)
      .where(and(eq(tripMembers.tripId, tripId), inArray(tripMembers.id, ids)))
    for (const r of rows) names[r.id] = r.name
  }
  return names
}

/** API (dollars) shape of a snapshot, for the history view's diffs. */
export function snapJson(
  entity: Entity,
  snap: SnapOf[Entity] | null,
): Record<string, unknown> | null {
  if (!snap) return null
  switch (entity) {
    case 'trip': {
      const t = snap as TripSnap
      return {
        name: t.name,
        location: t.location,
        startDate: t.startDate,
        endDate: t.endDate,
        currencyCode: t.currencyCode,
        status: t.status,
        budget: t.budgetCents === null ? null : centsToDollars(t.budgetCents),
        categoryBudgets: t.categoryBudgets
          ? Object.fromEntries(
              Object.entries(t.categoryBudgets).map(([k, v]) => [k, centsToDollars(v)]),
            )
          : null,
      }
    }
    case 'expense': {
      const e = snap as ExpenseSnap
      return {
        date: e.date,
        description: e.description,
        category: e.category,
        paidBy: e.paidBy,
        amount: centsToDollars(e.amountCents),
        splitMode: e.splitMode,
        participants: e.participants.map((p) => p.memberId),
        ...(e.splitMode === 'shares'
          ? {
              splits: Object.fromEntries(
                e.participants.map((p) => [p.memberId, p.shareUnits ?? 1]),
              ),
            }
          : e.splitMode === 'exact'
            ? {
                splits: Object.fromEntries(
                  e.participants.map((p) => [p.memberId, centsToDollars(p.amountCents ?? 0)]),
                ),
              }
            : {}),
        receiptUrl: e.receiptUrl,
        items: e.items ? itemsToJson(e.items) : null,
        original: originalToJson({
          originalAmountCents: e.originalAmountCents ?? null,
          originalCurrency: e.originalCurrency ?? null,
          fxRate: e.fxRate ?? null,
        }),
      }
    }
    case 'charge': {
      const c = snap as ChargeSnap
      return {
        from: c.fromMember,
        to: c.toMember,
        description: c.description,
        amount: centsToDollars(c.amountCents),
      }
    }
    case 'settlement': {
      const s = snap as SettlementSnap
      return {
        from: s.fromMember,
        to: s.toMember,
        date: s.date,
        note: s.note,
        amount: centsToDollars(s.amountCents),
        status: s.status ?? 'confirmed',
      }
    }
    case 'member': {
      const m = snap as MemberSnap
      return { name: m.name, color: m.color, linked: m.userId !== null, role: m.role }
    }
  }
}

/** Who took an entry's effect back out, and how. */
export type Superseded = {
  kind: 'undone' | 'rolled_back'
  byActivityId: string
  actorName: string
  createdAt: Date
}

type HistoryAction = {
  id: string
  seq: number
  type: string
  refId: string | null
  actorName: string
  createdAt: Date
  /** history.restored: the point's seq and whether the point itself was included. */
  restoreFrom?: { seq: number; inclusive: boolean }
}

/**
 * Which entries are currently undone or rolled back, given every undo and
 * restore on the trip. Worked out from the chain rather than stored, so
 * undoing an undo brings its target back to life with no bookkeeping.
 * Walks newest first: an action only counts while nothing later cancelled it.
 */
export function resolveSuperseded(
  actions: HistoryAction[],
): (entry: { id: string; seq: number }) => Superseded | null {
  const marked = new Map<string, Superseded>()
  const restores: { lo: number; hi: number; inclusive: boolean; by: Superseded }[] = []
  const coveredBy = (seq: number) =>
    restores.find((r) => (r.inclusive ? seq >= r.lo : seq > r.lo) && seq < r.hi)?.by ?? null

  for (const a of [...actions].sort((x, y) => y.seq - x.seq)) {
    const covered = coveredBy(a.seq)
    if (covered && !marked.has(a.id)) marked.set(a.id, covered)
    if (marked.has(a.id) || !a.refId) continue
    const by = { byActivityId: a.id, actorName: a.actorName, createdAt: a.createdAt }
    if (a.type === 'history.reverted') {
      if (!marked.has(a.refId)) marked.set(a.refId, { kind: 'undone', ...by })
    } else if (a.type === 'history.restored' && a.restoreFrom) {
      restores.push({
        lo: a.restoreFrom.seq,
        hi: a.seq,
        inclusive: a.restoreFrom.inclusive,
        by: { kind: 'rolled_back', ...by },
      })
    }
  }
  return (entry) => marked.get(entry.id) ?? coveredBy(entry.seq)
}
