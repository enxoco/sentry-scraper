import Replay from '#models/replay'
import env from '#start/env'
import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
const SENTRY_TOKEN = env.get('SENTRY_TOKEN')
const SENTRY_ORG = env.get('SENTRY_ORG')
let recordsUpdated = 0
import redis from '@adonisjs/redis/services/main'


interface ApiResponse<T> {
  data: T;
  // optionally, you can define `meta`, `errors`, etc. if your API returns them
}

interface SentryPagination {
  previous: string;
  hasPreviousResults: boolean;
  hasNextResults: boolean;
  next: string
}
export default class ReplaysController {

  public async stats({ request, response }: HttpContext) {
    const {sendToWebhook} = request.qs()
    const cacheKey = `replays:sync:latest_version`
    const latestFetchVersion = await redis.get(`replays:fetch:latest_version`)
    const latestQueryVersion = await redis.get(`replays:stats:latest_version`)
    if (latestFetchVersion == latestQueryVersion) {
      let results
      results = await redis.get(`replays:sync:version:${latestQueryVersion}:results`) 
      if (!results) {
        console.log('no data in cache, updating')
        results = await getResults()
            await redis.set(`replays:sync:version:${latestQueryVersion}:results`, JSON.stringify(results))

      }
      console.log('resultssdsdfds')
      return response.json(results)
    } else {
      let results = await getResults()
    console.log('results quer', latestQueryVersion)
    await redis.set(`replays:stats:version:${latestQueryVersion}:results`, JSON.stringify(results))
    await redis.set(`replays:stats:latest_version`, latestFetchVersion)
    await redis.set(`replays:fetch:latest_version`, latestFetchVersion)
    return response.json(results)
    if (sendToWebhook) {
          try {
            console.log('syncing to webhook')
    await fetch(env.get('WEBHOOK_URL'), 
      {
        headers: 
        {
          'content-type': 'application/json'
        }, 
        method: 'POST',
        body: JSON.stringify(results.rows)
      }
    )
  } catch(e) {
    console.error('error sending webhook data', e)
  }
    }
    }

    response.json(results.rows)
  }
  public async list({ request, inertia }: HttpContext) {
    const page = request.input('page', 1)
    const perPage = 20
    const cacheKey = `replays:page:${page}`

    let data = await redis.get(cacheKey)
    let paginated, meta, replays

    if (data) {
      ({ paginated, meta, replays } = JSON.parse(data))
    } else {
      paginated = await Replay.query().paginate(page, perPage)
      paginated.baseUrl('/list')

      const json = paginated.toJSON()

      meta = {
        ...json.meta,
        links: buildPaginationLinks(json.meta)
      }

      replays = json.data

      await redis.set(cacheKey, JSON.stringify({ paginated, meta, replays }), 'EX', 60)
    }

    return inertia.render('Replays/Index', {
      data: {
        replays,
        meta
      }
    })


  }

  async index({ request, response }: HttpContext) {
    const { statsPeriod, start, end } = request.qs()
    recordsUpdated = 0

    let queryString: string = '?statsPeriod=24h'// Default in case none is provided
    if (statsPeriod) {
      queryString = `?statsPeriod=${statsPeriod}`
    } else if (start && end) {
      queryString = `?start=${start}&end=${end}`
    }
    const replays = await fetchBatch(`https://sentry.io/api/0/organizations/${SENTRY_ORG}/replays/${queryString}`)
    let latestVersion = await redis.get(`replays:fetch:latest_version`)
    if (!latestVersion) {
      redis.set('replays:fetch:latest_version', 1)
    } else {
      redis.set('replays:fetch:latest_version', ++latestVersion)
    }

    return response.json(replays)
  }

}


async function fetchBatch(url: string) {
  const options: RequestInit = {
    headers: {
      Authorization: `Bearer ${SENTRY_TOKEN}`
    }
  }
  const req = await fetch(url, options)
  if (!req.ok) {
    throw new Error(`Request failed with status ${req.status}`);
  }

  const resp = await req.json() as ApiResponse<Replay[]>;
  const replays = resp.data;
  const headers = req.headers

  const cleanedData = replays.map(record => sanitizeInput(record, Replay.allowedFields))

  let updated = await Replay.updateOrCreateMany('id', cleanedData)
  recordsUpdated = recordsUpdated + updated.length
  const linkHeader = headers.get('link')
  if (!linkHeader) {
    return { error: 'link header missing from Sentry API response' }
  }
  const pagination: SentryPagination = parseSentryLinkHeader(linkHeader)

  if (pagination.hasNextResults == true) {
    console.log('fetching', pagination.next)
    await fetchBatch(pagination.next)
  }
  console.log('no more results')
  return { recordsUpdated }

}
function parseSentryLinkHeader(header: string): SentryPagination {
  const links = header.split(',').map(part => part.trim())

  let result = {} as SentryPagination
  for (const link of links) {
    const match = link.match(/<([^>]+)>;\s*rel="([^"]+)";\s*results="([^"]+)";\s*cursor="([^"]+)"/)
    if (!match) continue

    const [, url, rel, results] = match

    if (rel === 'previous') {
      result.previous = url
      result.hasPreviousResults = results === 'true'
    } else if (rel === 'next') {
      result.next = url
      result.hasNextResults = results === 'true'
    }
  }

  return result
}

function sanitizeInput(data: Record<string, any>, allowedFields: string[]) {
  return allowedFields.reduce((acc, key) => {
    if (key in data) acc[key] = data[key]
    return acc
  }, {} as Record<string, any>)
}

function buildPaginationLinks(meta: { previousPageUrl: string, lastPage: number; currentPage: number; nextPageUrl: string }) {
  const links = []

  // Previous
  links.push({
    url: meta.previousPageUrl,
    label: '&laquo; Prev',
    active: false
  })

  for (let page = 1; page <= meta.lastPage; page++) {
    links.push({
      url: `/list?page=${page}`,
      label: page.toString(),
      active: page === meta.currentPage
    })
  }

  // Next
  links.push({
    url: meta.nextPageUrl,
    label: 'Next &raquo;',
    active: false
  })

  return links
}

async function getResults(){
      let results = await db.rawQuery(`
      SELECT
        u.display_name,
        u.sessions,
        u.total_time_seconds,
        u.total_time_readable,
        u.average_session_time_readable,
        u.average_time_seconds,
        r.id AS last_session_id,
        r.finished_at AS last_session_time

      FROM (
        -- Aggregate sessions in the last 30 days
        SELECT
          "user" ->> 'display_name' AS display_name,
          COUNT(duration) AS sessions,
          SUM(duration) AS total_time_seconds,
          AVG(duration) AS average_time_seconds,
          CONCAT(
            FLOOR(SUM(duration) / 86400), 'd ',
            FLOOR(MOD(SUM(duration), 86400) / 3600), 'h ',
            FLOOR(MOD(SUM(duration), 3600) / 60), 'm'
          ) AS total_time_readable,
          CONCAT(
            FLOOR(COUNT(duration) / 86400), 'd ',
            FLOOR(MOD(COUNT(duration), 86400) / 3600), 'h ',
            FLOOR(MOD(COUNT(duration), 3600) / 60), 'm'
          ) AS average_session_time_readable
        FROM
          replays
        WHERE
          finished_at >= NOW() - INTERVAL '30 days'
        GROUP BY
          "user" ->> 'display_name'
      ) u

      -- LATERAL JOIN to get latest session (either within 30d or fallback to latest overall)
      JOIN LATERAL (
        SELECT id, finished_at
        FROM replays
        WHERE "user" ->> 'display_name' = u.display_name
        ORDER BY
          CASE WHEN finished_at >= NOW() - INTERVAL '30 days' THEN 0 ELSE 1 END,
          finished_at DESC
        LIMIT 1
      ) r ON true

      ORDER BY
        u.total_time_seconds DESC;`
    )
    return results
}