// The types as an app reads them, checked by tsc: c.var.datacircle typed with and without the app's Env, the answers
// typed, wrong options refused.
import { Hono } from 'hono'
import { DatacircleClient, DatacircleError, datacircle, datacircleApp, type Api, type BestPlans, type DatacircleEnv, type PlanSearch, type Provider } from '../src/index.js'

const app = new Hono()
app.use(datacircle({ timeout: 10_000 }))
app.route('/datacircle', datacircleApp())
app.get('/best/:slug', async (c) => {
  const best: BestPlans = await c.var.datacircle.bestPlans(c.req.param('slug'), { limit: 3 })
  const rank: number | null | undefined = best.plans[0].rank
  return c.json({ rank, provider: best.plans[0].provider })
})

const typed = new Hono<DatacircleEnv>()
typed.use(datacircle())
typed.get('/', async (c) => {
  const apis: Api[] = await c.get('datacircle').listApis()
  const found: PlanSearch = await c.var.datacircle.searchPlans({ api: apis[0].slug, sort: 'price', limit: 2 })
  const provider: Provider = await c.var.datacircle.provider('hunter', { plans: 'best' })
  return c.json({ total: found.total, apis: provider.apis.length })
})

const client = new DatacircleClient({ fetch: globalThis.fetch, baseURL: 'https://api.datacircle.dev/v1' })
datacircle({ client })
datacircleApp({ client })
const error = new DatacircleError('no API has the slug x', 404, 404, { error: 'no API has the slug x' })
const status: number = error.status
const res: Response = error.getResponse()

// @ts-expect-error sort is score, provider or price
void client.searchPlans({ sort: 'cheapest' })
// @ts-expect-error plans is all, best or none
void client.provider('hunter', { plans: 'some' })
// @ts-expect-error the timeout is milliseconds
datacircle({ timeout: '10s' })
// @ts-expect-error bestPlans takes a slug
void client.bestPlans()

export { app, typed, status, res }
