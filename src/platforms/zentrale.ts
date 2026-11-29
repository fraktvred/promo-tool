import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { env } from '../browser.ts'
import { descriptionHtml } from './eventbrite.ts'
import type { Event, Platform } from './types.ts'

// ZENTRALE (zentrale.events) is rausgegangen.de's organizer portal. No public API: event creation
// is a server-rendered Django wizard (django-livecomponents + htmx). We replay its HTTP requests —
// field names, endpoints and the exact request shapes come from a logged-in HAR capture (2026-11-30).
//
// The wizard: login → title → subevents (date + venue) → description (+ image) → ticketing → price →
// summary. We stop at the summary page WITHOUT publishing: like the fraktvred.com platform, the event
// is left as a draft for a human to review and publish in ZENTRALE. The site sits behind Bunny Shield,
// which 403s plain clients, so every request carries a browser User-Agent.

const BASE = 'https://zentrale.events'
const UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'
// The livecomponents component holding the date + venue picker on the subevents step (stable id).
const SUBEVENT_COMPONENT = '|create_event/subevents_create_list:0|create_event/subevent_create:0'
const MISSING_FLYER = 'ZENTRALE requires a flyer image.'

type VenueChoice = { value: string; display: { title: string } }

/** Both date formats the save command wants: ISO-with-seconds and space-separated, Berlin wall clock. */
export function zentraleSubeventDates(e: Event) {
  const iso = (s: string) => `${s}:00`
  const space = (s: string) => s.replace('T', ' ')
  return { startIso: iso(e.start), startSpace: space(e.start), endIso: iso(e.end), endSpace: space(e.end) }
}

/** Price step fields from the free-text price. Numeric → paid; a "12-15" range → min/max. */
export function zentralePriceFields(e: Event): Record<string, string> {
  const raw = e.price?.trim() ?? ''
  const common = { ...(e.ticketUrl ? { ticket_url: e.ticketUrl } : {}), price_description: '' }
  const paid = (min: string, max: string) =>
    ({ 'radio-1': 'paid', pricing_type: 'paid', use_price_range: 'true', min_price: min, max_price: max, ...common })
  const range = raw.match(/^(\d+(?:[.,]\d+)?)\s*[-–]\s*(\d+(?:[.,]\d+)?)$/)
  if (range) return paid(range[1].replace(',', '.'), range[2].replace(',', '.'))
  if (/^\d+([.,]\d+)?$/.test(raw)) return paid(raw.replace(',', '.'), raw.replace(',', '.'))
  // shortcut: free/PWYC price wasn't in the capture; send as free with the raw text as description.
  // Upgrade (confirm the field names) when a free-entry event is captured.
  return { 'radio-1': 'free', pricing_type: 'free', ...common, ...(raw ? { price_description: raw } : {}) }
}

/** Best venue match among ZENTRALE's search results; the human verifies it on the summary page. */
export function pickVenue(choices: VenueChoice[], venue: string): VenueChoice | undefined {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
  const want = norm(venue)
  const head = norm(venue.split(/[+,]/)[0])
  return (
    choices.find((c) => norm(c.display.title) === want) ??
    choices.find((c) => norm(c.display.title).startsWith(head)) ??
    choices[0]
  )
}

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
}

/** Minimal cookie jar + browser-like fetch; redirects are manual so wizard steps expose Location. */
class Session {
  private cookies = new Map<string, string>()
  csrf() {
    const t = this.cookies.get('csrftoken')
    if (!t) throw new Error('ZENTRALE: no csrftoken cookie (not logged in?)')
    return t
  }
  async req(method: string, path: string, opts: { body?: BodyInit; headers?: Record<string, string> } = {}) {
    const url = path.startsWith('http') ? path : BASE + path
    const res = await fetch(url, {
      method,
      body: opts.body,
      redirect: 'manual',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/json,*/*',
        'Accept-Language': 'de-DE,de;q=0.9',
        ...(this.cookies.size ? { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...opts.headers,
      },
    })
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';', 1)[0]
      const i = pair.indexOf('=')
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
    }
    return res
  }
}

const csrfField = (html: string) =>
  html.match(/name="csrfmiddlewaretoken"\s+value="([^"]+)"/)?.[1]

const form = (fields: Record<string, string>) => {
  const p = new URLSearchParams(fields)
  return { body: p, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
}

async function login(s: Session) {
  const html = await (await s.req('GET', '/login/')).text()
  const token = csrfField(html) ?? s.csrf()
  const res = await s.req('POST', '/login/', {
    ...form({
      csrfmiddlewaretoken: token,
      'login_view-current_step': 'auth',
      'auth-username': env('ZENTRALE_EMAIL'),
      'auth-password': env('ZENTRALE_PASSWORD'),
    }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${BASE}/login/` },
  })
  if (res.status !== 302) throw new Error('ZENTRALE login failed — check ZENTRALE_EMAIL / ZENTRALE_PASSWORD.')
}

/** POST a wizard step (csrf scraped from its own GET); returns the 302 Location (next step). */
async function postStep(s: Session, path: string, fields: Record<string, string>): Promise<string> {
  const html = await (await s.req('GET', path)).text()
  const token = csrfField(html)
  if (!token) throw new Error(`ZENTRALE: no CSRF token on ${path}`)
  const res = await s.req('POST', path, {
    ...form({ csrfmiddlewaretoken: token, ...fields }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: BASE + path },
  })
  const location = res.headers.get('location')
  if (res.status !== 302 || !location) throw new Error(`ZENTRALE ${path} → ${res.status} (expected redirect)`)
  return location
}

async function uploadFlyer(s: Session, imagePath: string, referer: string): Promise<string> {
  const bytes = await readFile(imagePath)
  const contentType = CONTENT_TYPES[extname(imagePath).toLowerCase()] ?? 'application/octet-stream'
  const signed = await s.req('POST', '/file-upload/sign/', {
    body: JSON.stringify({ kind: 'image', filename: basename(imagePath), content_type: contentType, size: bytes.length }),
    headers: { 'Content-Type': 'application/json', 'X-CSRFToken': s.csrf(), Referer: referer },
  })
  if (!signed.ok) throw new Error(`ZENTRALE image sign → ${signed.status}: ${(await signed.text()).slice(0, 300)}`)
  const { url, headers, public_url } = (await signed.json()) as { url: string; headers: Record<string, string>; public_url: string }
  const put = await fetch(url, { method: 'PUT', body: bytes, headers: { ...headers, 'Content-Type': contentType } })
  if (!put.ok) throw new Error(`ZENTRALE image upload → ${put.status}`)
  return public_url
}

export const zentrale: Platform = {
  id: 'zentrale',
  name: 'Rausgegangen (ZENTRALE)',
  envVars: ['ZENTRALE_EMAIL', 'ZENTRALE_PASSWORD', 'ZENTRALE_CATEGORY', 'ZENTRALE_ORGANIZER_PAGE'],
  preview(e) {
    if (!e.imagePath) throw new Error(MISSING_FLYER)
    const d = zentraleSubeventDates(e)
    return [
      { label: 'On publish', text: 'Created as a DRAFT up to the summary step — review & publish it in ZENTRALE. The venue is matched against ZENTRALE’s list by name; verify the match before publishing.' },
      { label: 'Title', text: e.title },
      { label: 'Category', text: process.env.ZENTRALE_CATEGORY || '(ZENTRALE_CATEGORY not set)' },
      { label: 'Date', text: `${d.startSpace} – ${d.endSpace} (Europe/Berlin)` },
      { label: 'Venue (search term)', text: e.venue },
      { label: 'Flyer', image: e.imagePath },
      { label: 'Tags', text: process.env.ZENTRALE_TAGS || '(ZENTRALE_TAGS not set)' },
      { label: 'Description', html: descriptionHtml(e) },
      { label: 'Ticketing', text: 'External (not_rausgegangen)' },
      { label: 'Price', json: zentralePriceFields(e) },
    ]
  },
  async publish(e) {
    if (!e.imagePath) throw new Error(MISSING_FLYER)
    const s = new Session()
    await login(s)

    // Step 1 — title: redirect carries the new event id.
    const toSubevents = await postStep(s, '/dorf/events/create/title', {
      title: e.title,
      category: env('ZENTRALE_CATEGORY'),
    })
    const id = toSubevents.match(/\/events\/([0-9a-f-]{36})\//)?.[1]
    if (!id) throw new Error(`ZENTRALE: could not read event id from "${toSubevents}"`)

    // Step 2 — subevents: parse the livecomponents session, search the venue, save the date.
    const subUrl = `/dorf/events/${id}/create/subevents`
    const subHtml = await (await s.req('GET', subUrl)).text()
    const sessionId = subHtml.match(/session_id=([A-Za-z0-9_-]{16,})/)?.[1]
    if (!sessionId) throw new Error('ZENTRALE: no livecomponents session_id on the date step')

    const searchUrl = `/livecomponents/command_request/${encodeURIComponent(SUBEVENT_COMPONENT)}` +
      `?session_id=${sessionId}&command_name=search&search_field=location&q=${encodeURIComponent(e.venue)}`
    const choices = (await (await s.req('GET', searchUrl, { headers: { Referer: BASE + subUrl } })).json()) as VenueChoice[]
    const venue = pickVenue(choices, e.venue)
    if (!venue) {
      // shortcut: creating a brand-new venue (ZENTRALE's Google-Places flow) isn't implemented.
      // Add the venue once in ZENTRALE, then re-run. Upgrade if new venues become common.
      throw new Error(`ZENTRALE: venue "${e.venue}" not found in its list — add it in ZENTRALE first.`)
    }

    const d = zentraleSubeventDates(e)
    const save = new URLSearchParams()
    save.append('start_date', d.startIso); save.append('start_date', d.startSpace)
    save.append('end_date', d.endIso); save.append('end_date', d.endSpace)
    save.append('location', venue.value); save.append('event_id', id)
    const saveRes = await s.req(
      'POST',
      `/livecomponents/call_command/?session_id=${sessionId}&component_id=${encodeURIComponent(SUBEVENT_COMPONENT)}&command_name=save`,
      { body: save, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRFToken': s.csrf(), Referer: BASE + subUrl } },
    )
    if (!saveRes.ok) throw new Error(`ZENTRALE date save → ${saveRes.status}`)

    // Step 3 — description (with the uploaded flyer).
    const descUrl = `/dorf/events/${id}/create/description`
    const picture = await uploadFlyer(s, e.imagePath, BASE + descUrl)
    await postStep(s, descUrl, {
      picture,
      picture_credits: process.env.ZENTRALE_PICTURE_CREDITS ?? '',
      picture_alt: '',
      header_video_credit: '',
      organizer_description: descriptionHtml(e),
      tags: process.env.ZENTRALE_TAGS ?? '',
      accessibility_pictograms: '[]',
      video_url: '',
      artist_pages: '',
      organizer_pages: env('ZENTRALE_ORGANIZER_PAGE'),
    })

    // Step 4 — ticketing (we always link out to the organizer's own tickets).
    await postStep(s, `/dorf/events/${id}/create/ticketing/select`, { use_rausgegangen_ticketing: 'not_rausgegangen' })

    // Step 5 — price.
    await postStep(s, `/dorf/events/${id}/create/price`, zentralePriceFields(e))

    return {
      url: `${BASE}/dorf/events/${id}/create/summary`,
      note: `Draft created (venue: ${venue.display.title}) — review & publish it in ZENTRALE.`,
    }
  },
}
