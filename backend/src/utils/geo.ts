import { CITY_COORDS } from "../config";

const EARTH_RADIUS_KM = 6371;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle distance in kilometers between two lat/lng points.
 */
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

/**
 * Travel minutes assuming urban delivery speed (~22 km/h => ~2.7 min/km + 3 min pickup buffer, min 5).
 */
export function estimateTravelMinutes(distanceKm: number): number {
  const raw = Math.round(distanceKm * 2.5 + 3);
  return Math.max(5, Math.min(45, raw));
}

/**
 * Delivery ETA = prep_minutes + travel time from restaurant lat/lng to user lat/lng.
 */
export function calculateEtaMinutes(
  prepMinutes: number,
  restaurantLat: number,
  restaurantLng: number,
  userLat: number,
  userLng: number
): { distance_km: number; travel_minutes: number; eta_minutes: number } {
  const distance_km = haversineKm(restaurantLat, restaurantLng, userLat, userLng);
  const travel_minutes = estimateTravelMinutes(distance_km);
  return {
    distance_km,
    travel_minutes,
    eta_minutes: Math.round(prepMinutes + travel_minutes),
  };
}

export function getDefaultCoordsForCity(city: string): {
  lat: number;
  lng: number;
  address: string;
} {
  const entry = Object.entries(CITY_COORDS).find(
    ([k]) => k.toLowerCase() === city.trim().toLowerCase()
  );
  if (entry) {
    return {
      lat: entry[1].lat,
      lng: entry[1].lng,
      address: entry[1].defaultAddress,
    };
  }
  const fallback = CITY_COORDS.Bengaluru!;
  return {
    lat: fallback.lat,
    lng: fallback.lng,
    address: `${city}, India`,
  };
}
