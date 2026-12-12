/* eslint-disable @typescript-eslint/no-explicit-any */
import { isPostgresMode } from '@/lib/db.js'
import { createPostgresServiceClient } from '@/lib/postgresCompat/builder.js'

export interface DbError {
  message: string
  code?: string
  details?: string
  hint?: string
}

/** Row data is `any`: shapes are validated at the call sites. */
export interface DbResponse<T = any[]> {
  data: T | null
  error: DbError | null
  count?: number | null
}

/** Chainable query builder; awaiting it yields a {@link DbResponse}. */
/** `R` is the result shape: `any[]` for lists, `any` after `single()` / `maybeSingle()`. */
export interface DbQuery<R = any[]> extends PromiseLike<DbResponse<R>> {
  select(columns?: string, opts?: any): DbQuery<R>
  insert(rows: any, opts?: any): DbQuery<R>
  update(row: any, opts?: any): DbQuery<R>
  upsert(rows: any, opts?: any): DbQuery<R>
  delete(opts?: any): DbQuery<R>
  eq(column: string, value: any): DbQuery<R>
  neq(column: string, value: any): DbQuery<R>
  gt(column: string, value: any): DbQuery<R>
  gte(column: string, value: any): DbQuery<R>
  lt(column: string, value: any): DbQuery<R>
  lte(column: string, value: any): DbQuery<R>
  like(column: string, pattern: string): DbQuery<R>
  ilike(column: string, pattern: string): DbQuery<R>
  is(column: string, value: any): DbQuery<R>
  in(column: string, values: any[]): DbQuery<R>
  not(column: string, operator: string, value: any): DbQuery<R>
  or(filters: string, opts?: any): DbQuery<R>
  contains(column: string, value: any): DbQuery<R>
  overlaps(column: string, value: any): DbQuery<R>
  filter(column: string, operator: string, value: any): DbQuery<R>
  match(query: Record<string, any>): DbQuery<R>
  order(column: string, opts?: any): DbQuery<R>
  range(from: number, to: number): DbQuery<R>
  limit(count: number, opts?: any): DbQuery<R>
  single(): DbQuery<any>
  maybeSingle(): DbQuery<any>
}

/**
 * Query-builder style client (`.from().select().eq()`, `.rpc()`) backed by PostgreSQL.
 * The adapter in `postgresCompat/builder.ts` implements the subset of methods in use.
 */
export interface DbClient {
  from(table: string): DbQuery
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<DbResponse<any>>
}

/** Server-side database client (PostgreSQL / RDS). Requires DATABASE_URL. */
export function createDbClient(): DbClient {
  if (!isPostgresMode()) {
    throw new Error('DATABASE_URL is not set')
  }
  return createPostgresServiceClient() as unknown as DbClient
}
