import districts from '../data/telanganaDistricts.json' with { type: 'json' }

type Ring = [number, number][]
const rings: Ring[] = (districts as { features: { geometry: { type: string; coordinates: unknown } }[] }).features.flatMap((f) =>
  f.geometry.type === 'Polygon'
    ? [(f.geometry.coordinates as Ring[])[0]]
    : (f.geometry.coordinates as Ring[][]).map((p) => p[0]),
)

function inRing(lat: number, lng: number, ring: Ring): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

// The district shapes are simplified, so a point within ~0.05 degrees (about 5 km) of an edge still counts.
const EDGE_TOLERANCE = 0.05

/** True when the point is inside Telangana (any district polygon, with a small border tolerance). */
export function isInsideTelangana(lat: number, lng: number): boolean {
  return rings.some(
    (ring) => inRing(lat, lng, ring) || ring.some(([x, y]) => Math.abs(x - lng) < EDGE_TOLERANCE && Math.abs(y - lat) < EDGE_TOLERANCE),
  )
}
