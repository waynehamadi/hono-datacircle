// The middleware and the sub-app on the live API, https://api.datacircle.dev/v1, through Hono's app.request: one real
// call of each method, and the API's own refusals in its status and words.
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { DatacircleClient, DatacircleError, datacircle, datacircleApp, type Api, type BestPlans, type PlanSearch, type Provider } from '../src/index.js'

it('live: the four calls and two refusals, through c.var.datacircle and through the sub-app', async () => {
  const client = new DatacircleClient({ timeout: 60_000 })
  const app = new Hono()
  app.use(datacircle({ client }))
  app.get('/client/apis', async (c) => c.json(await c.var.datacircle.listApis()))
  app.route('/datacircle', datacircleApp({ client }))
  const get = async <T>(path: string): Promise<[number, T]> => {
    const res = await app.request(path)
    return [res.status, await res.json() as T]
  }

  const [, apis] = await get<Api[]>('/client/apis')
  expect(apis.length).toBeGreaterThan(50)
  expect(apis.some((api) => api.slug === 'email-finder')).toBe(true)
  const [, routed] = await get<Api[]>('/datacircle/apis')
  expect(routed.map((api) => api.slug)).toEqual(apis.map((api) => api.slug))

  const [, best] = await get<BestPlans>('/datacircle/apis/email-finder/best?limit=3')
  expect(best.slug).toBe('email-finder')
  expect(best.plans.length).toBe(3)
  expect(best.plans[0].rank).toBe(1)
  expect(best.plans[0].score).toBeGreaterThan(0)
  expect(best.plans[0].page.startsWith('https://datacircle.dev/')).toBe(true)

  const [, found] = await get<PlanSearch>('/datacircle/plans?api=email-finder&query=hunter&sort=price&limit=2')
  expect(found.total).toBeGreaterThanOrEqual(1)
  expect(found.plans.length).toBeLessThanOrEqual(2)
  expect(found.plans.every((plan) => /hunter/i.test(plan.provider + plan.plan))).toBe(true)
  expect(found.plans.every((plan, i) => i === 0 || (plan.perThousand ?? Infinity) >= (found.plans[i - 1].perThousand ?? 0))).toBe(true)

  const [, provider] = await get<Provider>('/datacircle/providers/hunter?plans=best')
  expect(provider.slug).toBe('hunter')
  expect(provider.apis.length).toBeGreaterThan(0)
  expect(provider.apis.every((api) => (api.plans ?? []).length <= 1 && api.planCount >= 1)).toBe(true)
  const none = await client.provider('hunter', { plans: 'none' })
  expect(none.apis.every((api) => api.plans === undefined)).toBe(true)

  const [status404, missing] = await get<{ error: string, slugs: string[] }>('/datacircle/apis/not-an-api/best')
  expect(status404).toBe(404)
  expect(missing.error).toMatch(/no API has the slug not-an-api/)
  expect(missing.slugs).toContain('email-finder')
  const [status400, refused] = await get<{ error: string }>('/datacircle/plans?limit=99')
  expect([status400, refused.error]).toEqual([400, 'limit must be 1 or more and 50 or less'])
  await expect(client.bestPlans('not-an-api')).rejects.toSatisfy((e) => e instanceof DatacircleError && e.status === 404)
  console.log(`live: ${apis.length} APIs; best for email-finder: ${best.plans[0].provider} ${best.plans[0].plan} ${best.plans[0].score}; hunter on ${provider.apis.length} APIs`)
}, 120_000)
