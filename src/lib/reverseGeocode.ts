/** Street address for a GPS point, from OpenStreetMap Nominatim (free; asks for a User-Agent and about 1 request a second). */
export async function reverseGeocode(lat: number, lng: number, lang: 'en' | 'te'): Promise<string | null> {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}&accept-language=${lang}`
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'vocal-api-reverse-geocode' }, signal: AbortSignal.timeout(4000) })
    if (!res.ok) return null
    const data = (await res.json()) as { display_name?: string }
    return data.display_name?.slice(0, 300) ?? null
  } catch {
    return null
  }
}
