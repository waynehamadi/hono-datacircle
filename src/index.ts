// Hono middleware for Datacircle's open API: find the best GTM APIs. The API needs no key: https://api.datacircle.dev/v1
// (its spec: https://api.datacircle.dev/v1/openapi.json). More at https://datacircle.dev

import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/** The API's address. */
export const BASE_URL = 'https://api.datacircle.dev/v1'

/** This package's version, sent in each call's User-Agent. */
export const VERSION = '0.1.0'

const HEADERS = { Accept: 'application/json', 'Accept-Encoding': 'gzip', 'User-Agent': `datacircle-hono/${VERSION}` }

declare module 'hono' {
  interface ContextVariableMap {
    /** The four calls of Datacircle's open API, https://api.datacircle.dev/v1, set by datacircle(). */
    datacircle: DatacircleClient
  }
}

/** The variable datacircle() sets, for an app typed by its Env. */
export interface DatacircleEnv {
  Variables: {
    datacircle: DatacircleClient
  }
}

/** Where the client calls. Left out, it calls https://api.datacircle.dev/v1 with the runtime's fetch. */
export interface ClientOptions {
  /** The API's address, https://api.datacircle.dev/v1 when left out. */
  baseURL?: string
  /** The fetch the client uses (a proxy, a test). The runtime's fetch when left out. */
  fetch?: typeof globalThis.fetch
  /** Milliseconds a call may take, its wait on a 429 too, before it fails with a 504. No limit when left out. */
  timeout?: number
}

/** The middleware's options: a client's, or a client of your own, shared by datacircle() and datacircleApp(). */
export interface DatacircleOptions extends ClientOptions {
  client?: DatacircleClient
}

/** What each call takes beside its own options. */
export interface CallOptions {
  /** Stops the call, as a visitor gone or your own timeout would. */
  signal?: AbortSignal
}

export interface BestPlansOptions extends CallOptions {
  /** How many plans to give, 1 to 50. 10 when left out. */
  limit?: number | string
}

export interface SearchPlansOptions extends CallOptions {
  /** The API, its name or its slug as listApis() gives them. Every API when left out. */
  api?: string
  /** Words that must all appear in the provider's or plan's name, ignoring case and accents. */
  query?: string
  sort?: PlanSort
  /** How many plans to give, 1 to 50. 10 when left out. */
  limit?: number | string
  /** How many found plans to skip first. */
  offset?: number | string
}

export interface ProviderOptions extends CallOptions {
  /** Which of its plans each API gives: all (the default), best (its best alone) or none. */
  plans?: ProviderPlans
}

/**
 * A call that failed, as Hono's errors are: thrown, Hono's error handler answers with its status and the API's own
 * JSON, as 404 {"error": "no API has the slug ..."}. An API that fails or can't be reached is a 502, one that doesn't
 * answer within the timeout a 504.
 */
export class DatacircleError extends HTTPException {
  override name = 'DatacircleError'
  /** DATACIRCLE_ and the status: DATACIRCLE_404, DATACIRCLE_502. */
  readonly code: string
  /** The API's status, undefined when it didn't answer. */
  readonly apiStatus: number | undefined
  /** The API's JSON answer, like {error, slugs} for an unknown API. */
  readonly body: Record<string, unknown> | undefined
  /** Retry-After on a 429, sent again by getResponse(). */
  readonly headers: Record<string, string>

  constructor (message: string, status: number, apiStatus?: number, body?: Record<string, unknown>, cause?: unknown, headers: Record<string, string> = {}) {
    super(status as ContentfulStatusCode, { message, cause })
    this.code = 'DATACIRCLE_' + status
    this.apiStatus = apiStatus
    this.body = body
    this.headers = headers
  }

  /** The answer Hono's error handler sends: the API's status and its JSON, or {error} in this error's words. */
  override getResponse (): Response {
    return new Response(JSON.stringify(this.body ?? { error: this.message }), {
      status: this.status,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', ...this.headers }
    })
  }
}

/**
 * The four calls of Datacircle's open API. No key. Each gives the API's answer as it is; a call that fails throws a
 * DatacircleError in the API's words.
 */
export class DatacircleClient {
  #base: string
  #fetch: typeof globalThis.fetch
  #timeout: number | undefined

  constructor (options: ClientOptions = {}) {
    this.#base = (options.baseURL ?? BASE_URL).replace(/\/+$/, '')
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.#timeout = options.timeout
  }

  /** GET /apis: every API on the sheet, in its order, with its slug, its counts and its best plan. */
  listApis (options: CallOptions = {}): Promise<Api[]> {
    return this.#get('/apis', {}, options.signal)
  }

  /** GET /apis/{slug}/best: the API's plans, best first by score, each with its rank. */
  bestPlans (slug: string, options: BestPlansOptions = {}): Promise<BestPlans> {
    return this.#get(`/apis/${encodeURIComponent(slug)}/best`, { limit: options.limit }, options.signal)
  }

  /** GET /plans: every plan, or an API's, or those whose provider or plan name holds every word of query. */
  searchPlans (options: SearchPlansOptions = {}): Promise<PlanSearch> {
    const { api, query, sort, limit, offset } = options
    return this.#get('/plans', { api, query, sort, limit, offset }, options.signal)
  }

  /** GET /providers/{slug}: one provider on each API it sells, with its rank there. */
  provider (slug: string, options: ProviderOptions = {}): Promise<Provider> {
    return this.#get(`/providers/${encodeURIComponent(slug)}`, { plans: options.plans }, options.signal)
  }

  /** Calls one path and gives its JSON. A 429 is waited for once, a minute at most. */
  async #get<T> (path: string, query: Record<string, string | number | undefined>, signal: AbortSignal | undefined): Promise<T> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
    }
    const search = params.toString()
    const url = this.#base + path + (search !== '' ? '?' + search : '')
    const { signal: callSignal, timedOut, done } = this.#link(signal)
    try {
      for (let attempt = 0; ; attempt++) {
        let response: Response
        let text: string
        try {
          // Gzip asked by name, as the fetch of Workers asks for nothing itself, and unpacked by every runtime's fetch:
          // some answers are over 10 MB whole.
          response = await this.#fetch(url, { headers: HEADERS, signal: callSignal })
          if (response.status === 429 && attempt === 0) {
            let wait = Number.parseInt(response.headers.get('Retry-After') ?? '', 10)
            if (!(wait >= 1 && wait <= 60)) wait = 60
            await response.body?.cancel()
            await sleep(wait * 1000, callSignal)
            continue
          }
          text = await response.text()
        } catch (error) {
          if (signal?.aborted) throw error
          if (timedOut()) throw new DatacircleError(`datacircle: no answer in ${this.#timeout} ms`, 504, undefined, undefined, error)
          throw new DatacircleError(`datacircle: ${error instanceof Error ? error.message : String(error)}`, 502, undefined, undefined, error)
        }
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          body = undefined
        }
        if (response.status >= 400 && response.status < 500) {
          const object = isObject(body) ? body : undefined
          const words = typeof object?.error === 'string' && object.error !== '' ? object.error : `${response.status} ${response.statusText}`.trim()
          const retryAfter = response.headers.get('Retry-After')
          const headers: Record<string, string> = response.status === 429 && retryAfter ? { 'Retry-After': retryAfter } : {}
          throw new DatacircleError(words, response.status, response.status, object, undefined, headers)
        }
        if (!response.ok || body === undefined) {
          throw new DatacircleError(`datacircle: ${response.status} ${response.statusText}`.trim(), 502, response.status)
        }
        return body as T
      }
    } finally {
      done()
    }
  }

  /** The call's signal: the caller's, and the client's timeout. */
  #link (signal: AbortSignal | undefined): { signal: AbortSignal | undefined, timedOut: () => boolean, done: () => void } {
    const timeout = this.#timeout
    if (timeout === undefined && signal === undefined) return { signal: undefined, timedOut: () => false, done: () => {} }
    const controller = new AbortController()
    let expired = false
    const onAbort = (): void => controller.abort(signal?.reason)
    if (signal?.aborted) controller.abort(signal.reason)
    else signal?.addEventListener('abort', onAbort, { once: true })
    const timer = timeout === undefined
      ? undefined
      : setTimeout(() => {
        expired = true
        controller.abort(new Error(`no answer in ${timeout} ms`))
      }, timeout)
    return {
      signal: controller.signal,
      timedOut: () => expired,
      done: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}

function isObject (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sleep (ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** The options' client, or a new one on them. */
function clientOf (options: DatacircleOptions = {}): DatacircleClient {
  if (options.client !== undefined) return options.client
  const { baseURL, fetch, timeout } = options
  return new DatacircleClient({ baseURL, fetch, timeout })
}

/** Middleware that sets c.var.datacircle, one DatacircleClient for every request, then goes on. */
export function datacircle (options?: DatacircleOptions): MiddlewareHandler<DatacircleEnv> {
  const client = clientOf(options)
  return async function datacircleMiddleware (c, next) {
    c.set('datacircle', client)
    await next()
  }
}

/**
 * A Hono app to mount, as app.route('/datacircle', datacircleApp()): GET /apis, /apis/:slug/best, /plans and
 * /providers/:slug below it answer with the API's JSON, only the API's own query parameters passed on. A call that
 * fails throws a DatacircleError, which Hono's error handler answers in the API's status and words. A visitor gone
 * before the answer stops the call.
 */
export function datacircleApp (options?: DatacircleOptions): Hono {
  const client = clientOf(options)
  return new Hono()
    .get('/apis', async (c) => answer(c.req.raw.signal, (signal) => client.listApis({ signal })))
    .get('/apis/:slug/best', async (c) => answer(c.req.raw.signal, (signal) => client.bestPlans(c.req.param('slug'), { limit: c.req.query('limit'), signal })))
    .get('/plans', async (c) => answer(c.req.raw.signal, (signal) => client.searchPlans({
      api: c.req.query('api'),
      query: c.req.query('query'),
      sort: c.req.query('sort') as PlanSort | undefined,
      limit: c.req.query('limit'),
      offset: c.req.query('offset'),
      signal
    })))
    .get('/providers/:slug', async (c) => answer(c.req.raw.signal, (signal) => client.provider(c.req.param('slug'), {
      plans: c.req.query('plans') as ProviderPlans | undefined,
      signal
    })))
}

/** The call's answer as JSON. A visitor gone first is answered 499, the call stopped, nothing thrown to log. */
async function answer (signal: AbortSignal, call: (signal: AbortSignal) => Promise<unknown>): Promise<Response> {
  try {
    const body = await call(signal)
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  } catch (error) {
    if (signal.aborted && !(error instanceof DatacircleError)) return new Response(null, { status: 499 })
    throw error
  }
}

/** An API's best plan, as GET /apis gives it. */
export interface BestPlan {
  provider: string
  plan: string
  score: number
  /** The plan's price of 1,000 items in dollars. */
  perThousand: number | null
}

/** An API on the sheet: GET /apis gives every one, in the sheet's order. */
export interface Api {
  /** The API's name, like Employee email. */
  api: string
  /** The API's slug, like email-finder: bestPlans() and searchPlans() take it. */
  slug: string
  /** How many plans it has. */
  plans: number
  /** How many providers sell it. */
  providers: number
  /** The API's sheet on datacircle.dev, its plans and their prices. */
  sheetPage: string | null
  /** The API's best page on datacircle.dev, which ranks its providers. Null where it has none. */
  bestPage: string | null
  best: BestPlan | null
}

/** A plan: about 90 keys, the main ones typed here. Every key: https://datacircle.dev/fields */
export interface Plan {
  /** Who sells the endpoint. */
  provider: string
  /** The API's name, like Employee email. */
  api: string
  /** The plan's name. */
  plan: string
  /** Its rank on the API's best page, best first. Null where it has none. */
  rank?: number | null
  /** Our score out of 100. Null for a plan we haven't tested. */
  score: number | null
  /** The plan's price of 1,000 items in dollars. */
  perThousand: number | null
  /** What 1,000 calls that find nothing cost, in dollars. */
  notFoundPerThousand: number | null
  /** The plan's whole price, in its currency. */
  pay: number | null
  currency: string
  billing: string
  units: number | null
  unit: string
  strengths: string[]
  /** How long a call took, in milliseconds. */
  latencyMs: number | null
  website: string
  pricingPage: string
  docs: string
  /** The plan's page on datacircle.dev. */
  page: string
  [key: string]: unknown
}

/** GET /apis/{slug}/best: an API's plans, best first. */
export interface BestPlans {
  api: string
  slug: string
  sheetPage: string | null
  bestPage: string | null
  /** How many plans the API has. */
  total: number
  plans: Plan[]
}

/** GET /plans: the plans found. */
export interface PlanSearch {
  /** How many plans were found. */
  total: number
  /** How many found plans were skipped first. */
  offset: number
  /** The API's sheet on datacircle.dev, when the search names an API. */
  sheetPage?: string | null
  /** The API's best page on datacircle.dev, when the search names an API. Null where it has none. */
  bestPage?: string | null
  plans: Plan[]
}

/** One API a provider sells, in GET /providers/{slug}. */
export interface ProviderApi {
  api: string
  slug: string
  /** The provider's rank on the API's best page. Null where it has none. */
  rank: number | null
  sheetPage: string | null
  bestPage: string | null
  /** The provider's plans on this API: all, its best alone, or none, as the call asked. */
  plans?: Plan[]
  /** How many plans the provider has on this API. */
  planCount: number
}

/** GET /providers/{slug}: one provider on every API it sells. */
export interface Provider {
  provider: string
  slug: string
  website: string
  apis: ProviderApi[]
}

/** How searchPlans() sorts: score, best first (the default); provider, A to Z; price, lowest $ per 1,000 first. */
export type PlanSort = 'score' | 'provider' | 'price'

/** Which of a provider's plans provider() gives on each API: all (the default), best (its best alone) or none. */
export type ProviderPlans = 'all' | 'best' | 'none'
