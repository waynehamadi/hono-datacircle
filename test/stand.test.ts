// The middleware and the sub-app on a stand-in of the API (a local server answering gzip, as the API does), called
// through Hono's app.request and, for a visitor who leaves, over HTTP through @hono/node-server.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { createRequire } from 'node:module'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatacircleClient, DatacircleError, datacircle, datacircleApp, type DatacircleEnv } from '../src/index.js'

interface Seen { method: string, url: string, headers: IncomingMessage['headers'], closed: boolean }

const seen: Seen[] = []
let replies: Array<(req: IncomingMessage, res: ServerResponse) => void> = []
let stand: Server
let base: string

function json (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const zipped = gzipSync(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': zipped.length, ...headers })
  res.end(zipped)
}

/** The stand-in's default answer: the path and query it was called with. */
function echo (req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://stand')
  json(res, 200, { path: url.pathname, query: Object.fromEntries(url.searchParams) })
}

beforeAll(async () => {
  stand = createServer((req, res) => {
    const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, closed: false }
    seen.push(entry)
    res.on('close', () => { entry.closed = !res.writableFinished })
    ;(replies.shift() ?? echo)(req, res)
  })
  await new Promise<void>((resolve) => stand.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(stand.address() as AddressInfo).port}/v1`
})

afterAll(() => {
  stand.closeAllConnections()
  stand.close()
})

beforeEach(() => {
  seen.length = 0
  replies = []
})

function appOn (options: Parameters<typeof datacircle>[0] = {}): Hono<DatacircleEnv> {
  const app = new Hono<DatacircleEnv>()
  app.use(datacircle({ baseURL: base, ...options }))
  app.get('/best/:slug', async (c) => c.json(await c.var.datacircle.bestPlans(c.req.param('slug'), { limit: 3 })))
  app.route('/datacircle', datacircleApp({ baseURL: base, ...options }))
  return app
}

describe('the client through c.var.datacircle', () => {
  it('asks gzip, unpacks it, and names itself', async () => {
    const res = await appOn().request('/best/email-finder')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ path: '/v1/apis/email-finder/best', query: { limit: '3' } })
    expect(seen[0].headers['accept-encoding']).toBe('gzip')
    expect(seen[0].headers['user-agent']).toBe('datacircle-hono/0.1.0')
    expect(seen[0].headers.accept).toBe('application/json')
  })

  it('makes each call with its parameters, and leaves out empty ones', async () => {
    const client = new DatacircleClient({ baseURL: base + '/' })
    expect(await client.listApis()).toEqual({ path: '/v1/apis', query: {} })
    expect(await client.bestPlans('a b/c', { limit: 5 })).toEqual({ path: '/v1/apis/a%20b%2Fc/best', query: { limit: '5' } })
    expect(await client.searchPlans({ api: 'email-finder', query: 'hunter io', sort: 'price', limit: 2, offset: 4 }))
      .toEqual({ path: '/v1/plans', query: { api: 'email-finder', query: 'hunter io', sort: 'price', limit: '2', offset: '4' } })
    expect(await client.searchPlans({ api: '', query: undefined })).toEqual({ path: '/v1/plans', query: {} })
    expect(await client.provider('bright-data', { plans: 'best' })).toEqual({ path: '/v1/providers/bright-data', query: { plans: 'best' } })
  })

  it('sets one client for every request, or the one given', async () => {
    const client = new DatacircleClient({ baseURL: base })
    const app = new Hono()
    app.use(datacircle({ client }))
    const clients: DatacircleClient[] = []
    app.get('/', (c) => {
      clients.push(c.get('datacircle'), c.var.datacircle)
      return c.text('ok')
    })
    await app.request('/')
    await app.request('/')
    expect(clients.every((one) => one === client)).toBe(true)
  })

  it('uses the fetch given', async () => {
    const urls: string[] = []
    const client = new DatacircleClient({
      fetch: async (input) => {
        urls.push(String(input))
        return new Response('[]', { headers: { 'Content-Type': 'application/json' } })
      }
    })
    expect(await client.listApis()).toEqual([])
    expect(urls).toEqual(['https://api.datacircle.dev/v1/apis'])
  })
})

describe('the sub-app', () => {
  it('answers each path with the API\'s JSON, only its own parameters passed on', async () => {
    const app = appOn()
    const get = async (path: string): Promise<unknown> => {
      const res = await app.request(path)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toMatch(/^application\/json/)
      return res.json()
    }
    expect(await get('/datacircle/apis?limit=3')).toEqual({ path: '/v1/apis', query: {} })
    expect(await get('/datacircle/apis/email-finder/best?limit=3&x=1')).toEqual({ path: '/v1/apis/email-finder/best', query: { limit: '3' } })
    expect(await get('/datacircle/plans?api=email-finder&query=hunter&sort=price&limit=2&offset=1&debug=1'))
      .toEqual({ path: '/v1/plans', query: { api: 'email-finder', query: 'hunter', sort: 'price', limit: '2', offset: '1' } })
    expect(await get('/datacircle/plans?limit=2&limit=3')).toEqual({ path: '/v1/plans', query: { limit: '2' } })
    expect(await get('/datacircle/providers/hunter?plans=none')).toEqual({ path: '/v1/providers/hunter', query: { plans: 'none' } })
    expect(await get('/datacircle/apis/a%20b/best')).toEqual({ path: '/v1/apis/a%20b/best', query: {} })
  })

  it('answers HEAD, and leaves other paths and methods to the app', async () => {
    const app = appOn()
    app.post('/datacircle/apis', (c) => c.text('posted'))
    const head = await app.request('/datacircle/apis', { method: 'HEAD' })
    expect([head.status, await head.text()]).toEqual([200, ''])
    expect((await app.request('/datacircle/apis', { method: 'POST' })).status).toBe(200)
    expect((await app.request('/datacircle/other')).status).toBe(404)
    expect(seen.length).toBe(1)
  })

  it('answers the API\'s 404 and 400 in its status and words through Hono\'s own error handler', async () => {
    const app = appOn()
    replies.push((req, res) => json(res, 404, { error: 'no API has the slug bright-data', slugs: ['email-finder'] }))
    let res = await app.request('/datacircle/apis/bright-data/best')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await res.json()).toEqual({ error: 'no API has the slug bright-data', slugs: ['email-finder'] })
    replies.push((req, res) => json(res, 400, { error: 'limit must be 1 or more and 50 or less' }))
    res = await app.request('/best/email-finder')
    expect([res.status, await res.json()]).toEqual([400, { error: 'limit must be 1 or more and 50 or less' }])
  })

  it('gives the app\'s onError the DatacircleError, an HTTPException', async () => {
    const app = appOn()
    let caught: unknown
    app.onError((err, c) => {
      caught = err
      return c.json({ mine: err.message }, err instanceof HTTPException ? err.status : 500)
    })
    replies.push((req, res) => json(res, 404, { error: 'no provider has the slug nobody' }))
    const res = await app.request('/datacircle/providers/nobody')
    expect([res.status, await res.json()]).toEqual([404, { mine: 'no provider has the slug nobody' }])
    expect(caught).toBeInstanceOf(DatacircleError)
    expect(caught).toBeInstanceOf(HTTPException)
    expect(caught).toMatchObject({ name: 'DatacircleError', code: 'DATACIRCLE_404', status: 404, apiStatus: 404, body: { error: 'no provider has the slug nobody' } })
  })

  it('waits once on a 429 for its Retry-After, and answers the second 429 with it', async () => {
    const app = appOn()
    replies.push((req, res) => json(res, 429, { error: 'too many calls' }, { 'Retry-After': '1' }))
    const started = Date.now()
    let res = await app.request('/datacircle/apis')
    expect(res.status).toBe(200)
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    replies.push((req, res) => json(res, 429, { error: 'too many calls' }, { 'Retry-After': '1' }))
    replies.push((req, res) => json(res, 429, { error: 'too many calls' }, { 'Retry-After': '7' }))
    res = await app.request('/datacircle/apis')
    expect([res.status, res.headers.get('retry-after'), await res.json()]).toEqual([429, '7', { error: 'too many calls' }])
  })

  it('answers 502 when the API fails, answers HTML or can\'t be reached', async () => {
    const app = appOn()
    replies.push((req, res) => json(res, 500, { error: 'boom' }))
    let res = await app.request('/datacircle/apis')
    expect([res.status, await res.json()]).toEqual([502, { error: 'datacircle: 500 Internal Server Error' }])
    replies.push((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html></html>') })
    res = await app.request('/datacircle/apis')
    expect(res.status).toBe(502)
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((resolve) => closed.close(() => resolve()))
    res = await new Hono().route('/d', datacircleApp({ baseURL: `http://127.0.0.1:${port}/v1` })).request('/d/apis')
    expect(res.status).toBe(502)
    expect((await res.json()).error).toMatch(/^datacircle: /)
  })

  it('answers 504 past the timeout', async () => {
    replies.push(() => {})
    const res = await appOn({ timeout: 300 }).request('/datacircle/apis')
    expect([res.status, await res.json()]).toEqual([504, { error: 'datacircle: no answer in 300 ms' }])
  })

  it('stops a call on the caller\'s signal', async () => {
    replies.push(() => {})
    const controller = new AbortController()
    const call = new DatacircleClient({ baseURL: base }).listApis({ signal: controller.signal })
    setTimeout(() => controller.abort(new Error('mine')), 100)
    await expect(call).rejects.toThrow('mine')
  })

  it('stops the call when the visitor leaves, over HTTP', async () => {
    const app = appOn()
    let resolveListening: (port: number) => void
    const listening = new Promise<number>((resolve) => { resolveListening = resolve })
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolveListening(info.port))
    try {
      const port = await listening
      replies.push(() => {})
      const controller = new AbortController()
      const visit = fetch(`http://127.0.0.1:${port}/datacircle/providers/bright-data`, { signal: controller.signal })
      await waitFor(() => seen.length === 1)
      controller.abort()
      await expect(visit).rejects.toThrow()
      await waitFor(() => seen[0].closed)
      expect(seen[0].url).toBe('/v1/providers/bright-data')
    } finally {
      server.close()
    }
  })
})

describe('the built package', () => {
  it('is the same from require and import', async () => {
    const require = createRequire(import.meta.url)
    const cjs = require('@datacircle/hono')
    const name = '@datacircle/hono' // a name, so that tsc reads the types of src alone
    const esm = await import(name)
    for (const [mod, exception] of [[cjs, require('hono/http-exception').HTTPException], [esm, HTTPException]]) {
      expect(Object.keys(mod).sort()).toEqual(['BASE_URL', 'DatacircleClient', 'DatacircleError', 'VERSION', 'datacircle', 'datacircleApp'])
      expect(new mod.DatacircleError('x', 404)).toBeInstanceOf(exception)
      expect(mod.VERSION).toBe(require('../package.json').version)
    }
  })
})

async function waitFor (cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((resolve) => setTimeout(resolve, 50))
  expect(cond()).toBe(true)
}
