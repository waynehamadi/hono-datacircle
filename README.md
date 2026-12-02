# @datacircle/hono

Find the best GTM APIs. We benchmark all the GTM APIs and we put the results on our website. GTM means go-to-market. GTM APIs are the APIs sales and marketing teams use.

Our website: https://datacircle.dev

This package is Hono middleware. The middleware adds a `c.var.datacircle` object to each request. `c.var.datacircle` calls Datacircle's open API at https://api.datacircle.dev/v1. You need no key and no account.

| Method | What the method gives | Call |
| --- | --- | --- |
| `listApis()` | Every GTM API on Datacircle, with the API's slug, number of plans, number of providers and best plan | `GET /apis` |
| `bestPlans(slug, { limit })` | One API's plans, best score out of 100 first. Each plan comes with a rank and a price per 1,000 calls | `GET /apis/{slug}/best` |
| `searchPlans({ api, query, sort, limit, offset })` | Plans that match a provider or plan name, on all APIs or on one API. You can sort them by score, provider or price | `GET /plans` |
| `provider(slug, { plans })` | The APIs a provider sells, and the provider's rank on each API | `GET /providers/{slug}` |

The package has a Hono app to mount. The app answers `GET /apis`, `GET /apis/{slug}/best`, `GET /plans` and `GET /providers/{slug}` from your app's own address. The package works on Hono 4.7 or later, on Node 20 or later, Bun, Deno and Cloudflare Workers.

## Install

```bash
npm install @datacircle/hono
```

With Deno, import `npm:@datacircle/hono`. Add `"hono": "npm:hono@^4"` to the imports in `deno.json`. This package uses the types of Hono's npm package.

## Add the middleware

```ts
import { Hono } from 'hono'
import { datacircle } from '@datacircle/hono'

const app = new Hono()
app.use(datacircle())

app.get('/best/:slug', async (c) => {
  return c.json(await c.var.datacircle.bestPlans(c.req.param('slug'), { limit: 3 }))
})

export default app
```

`GET /best/email-finder` answers with the three best plans to find a person's work email. Each plan has a rank, a provider, a score, a price per 1,000 emails and a page on datacircle.dev.

## Mount the app

```ts
import { datacircleApp } from '@datacircle/hono'

app.route('/datacircle', datacircleApp())
```

| Path on your app | Datacircle API call |
| --- | --- |
| `GET /datacircle/apis` | `GET /apis` |
| `GET /datacircle/apis/:slug/best?limit=3` | `GET /apis/{slug}/best` |
| `GET /datacircle/plans?api=&query=&sort=&limit=&offset=` | `GET /plans` |
| `GET /datacircle/providers/:slug?plans=best` | `GET /providers/{slug}` |

The mounted app sends the Datacircle API only the Datacircle API's own query parameters. The mounted app stops a call when the visitor leaves before the answer.

## Errors

A call that fails throws a `DatacircleError`. A `DatacircleError` is Hono's `HTTPException`. Hono's own error handler answers with the API's status and the API's JSON. `GET /datacircle/apis/bright-data/best` answers with a 404 and `{ "error": "no API has the slug bright-data", "slugs": [...] }`.

| Case | Status |
| --- | --- |
| The API refuses the call, like an unknown slug or a limit over 50 | The API's own 400 or 404 |
| More than 60 calls in a minute from your server | 429, after one retry at the API's wait time |
| The API fails or can't be reached | 502 |
| No answer within `timeout` | 504 |

Your own `app.onError` gets the `DatacircleError`:

```ts
import { DatacircleError } from '@datacircle/hono'

app.onError((err, c) => {
  if (err instanceof DatacircleError) return c.json({ error: err.message }, err.status)
  return c.json({ error: 'Internal Server Error' }, 500)
})
```

`err.apiStatus` is the API's status. `err.body` is the API's answer. On an unknown slug, `err.body` holds the list of every API slug. On a 429, `err.headers` holds the API's `Retry-After`.

## Options

```ts
app.use(datacircle({
  timeout: 10_000, // milliseconds per call, the wait on a 429 too
  fetch: myFetch, // your own fetch, for a proxy or a test
  baseURL: 'https://api.datacircle.dev/v1'
}))
```

`datacircleApp()` takes the same options. To share one client, pass the client to `datacircle()` and to `datacircleApp()`:

```ts
import { DatacircleClient, datacircle, datacircleApp } from '@datacircle/hono'

const client = new DatacircleClient({ timeout: 10_000 })
app.use(datacircle({ client }))
app.route('/datacircle', datacircleApp({ client }))
```

Each method takes `{ signal }`, an `AbortSignal`, to stop the call.

To call the API outside Hono, use the client alone:

```ts
import { DatacircleClient } from '@datacircle/hono'

const datacircle = new DatacircleClient({ timeout: 10_000 })
const apis = await datacircle.listApis()
```

## Ask for less

`provider(slug)` gives every plan of the provider on each API. For a big provider, the answer is many megabytes. Pass `{ plans: 'best' }` to get the provider's best plan on each API. Pass `{ plans: 'none' }` to get the ranks alone. On the mounted app, add `?plans=best` or `?plans=none` to the URL.

## Links

- Datacircle: https://datacircle.dev
- The API's spec: https://api.datacircle.dev/v1/openapi.json
- The meaning of each key in a plan: https://datacircle.dev/fields

## License

MIT
