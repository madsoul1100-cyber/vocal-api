/**
 * In-process route smoke: boots the express app on a random port (not :3003), calls every registered route
 * with no login and fake ids, and fails on any 5xx or on a staff route that answers without auth.
 * Local DB only. Run: npx tsx scripts/smoke-routes.ts
 */
import '../src/loadEnv.js'
import type { AddressInfo } from 'node:net'
import app from '../src/app.js'

type Layer = { route?: { path: string; methods: Record<string, boolean> }; name?: string; handle?: { stack?: Layer[] }; regexp?: RegExp; keys?: { name: string }[] }
const routes: { method: string; path: string }[] = []
const mountPath = (l: Layer): string => {
  const src = l.regexp?.source ?? ''
  const m = src.replace('\\/?(?=\\/|$)', '').replace(/^\^/, '').replace(/\\\//g, '/').replace(/\$$/, '')
  let i = 0
  return m.replace(/\(\?:\(\[\^\\\/]\+\?\)\)/g, () => `:${l.keys?.[i++]?.name ?? 'x'}`)
}
function walk(stack: Layer[], prefix: string) {
  for (const l of stack) {
    if (l.route) for (const m of Object.keys(l.route.methods)) routes.push({ method: m.toUpperCase(), path: prefix + l.route.path })
    else if (l.name === 'router' && l.handle?.stack) walk(l.handle.stack, prefix + mountPath(l))
  }
}
const root = (app as unknown as { router?: { stack: Layer[] }; _router?: { stack: Layer[] } })
walk(root._router!.stack, "")

const server = app.listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const ID = '00000000-0000-0000-0000-000000000000'
const bad: string[] = []
let ok = 0
for (const r of routes) {
  const url = base + r.path.replace(/:[A-Za-z_]+/g, ID)
  try {
    const res = await fetch(url, { method: r.method, headers: { 'content-type': 'application/json' }, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : '{}' })
    const staff = /\/v2\/(?!public|auth)/.test(r.path)
    const body = res.status === 503 ? ((await res.json().catch(() => ({}))) as { code?: string }) : {}
    if (res.status === 503 && body.code) ok++ // feature switched off locally (companion, voice)
    else if (res.status >= 500) bad.push(`${r.method} ${r.path} -> ${res.status}`)
    else if (staff && res.status < 400) bad.push(`${r.method} ${r.path} -> ${res.status} answered without login`)
    else ok++
  } catch (e) {
    bad.push(`${r.method} ${r.path} -> ${(e as Error).message}`)
  }
}
server.close()
console.log(`${routes.length} routes, ${ok} ok, ${bad.length} problems`)
for (const b of bad) console.log('  ' + b)
process.exit(bad.length ? 1 : 0)
