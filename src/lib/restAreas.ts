"use client";

// Lieux de pause proches. Sur autoroute : aires de repos, aires de services, stations.
// Ailleurs : cafés, restaurants, parcs, parkings et stations, en variant les types.
// Source (OpenStreetMap, API Overpass : gratuite, sans clé).
// Seule la position partagée par le conducteur est envoyée, et uniquement pour cette recherche.

import { useEffect, useState } from "react";

export type RestKind = "rest" | "services" | "fuel" | "cafe" | "food" | "park" | "parking";
export type RestArea = {
  name: string;
  kind: RestKind;
  lat: number;
  lon: number;
  distanceKm: number;
};

export const REST_KIND_LABEL: Record<RestKind, string> = {
  rest: "Aire de repos",
  services: "Aire de services",
  fuel: "Station-service",
  cafe: "Café",
  food: "Restaurant",
  park: "Parc",
  parking: "Parking",
};
export const REST_KIND_ICON: Record<RestKind, string> = {
  rest: "🌳",
  services: "🛣️",
  fuel: "⛽",
  cafe: "☕",
  food: "🍽️",
  park: "🌳",
  parking: "🅿️",
};
/** Pénalité de distance : un café ou une vraie aire un peu plus loin vaut mieux qu'un simple parking. */
const WEIGHT: Record<RestKind, number> = { rest: 1, services: 1, cafe: 1, food: 1.3, park: 1.3, fuel: 1.5, parking: 2 };
const MAX_AREAS = 4;

// Serveurs publics parfois lents (10 à 90 s) : on interroge les trois en même temps et on garde le premier.
const SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; places: RestPlaces }>();

function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

export type RestPlaces = { areas: RestArea[]; motorway: boolean };
type OverpassElement = {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

function kindOf(t: Record<string, string>): RestKind | null {
  if (t.highway === "rest_area") return "rest";
  if (t.highway === "services") return "services";
  if (t.amenity === "fuel") return "fuel";
  if (t.amenity === "cafe") return "cafe";
  if (t.amenity === "restaurant" || t.amenity === "fast_food") return "food";
  if (t.amenity === "parking") return "parking";
  if (t.leisure === "park") return "park";
  return null;
}

/** Choisit les arrêts à proposer : les plus proches, et hors autoroute un de chaque type d'abord. */
export function pickPlaces(elements: OverpassElement[], lat: number, lon: number): RestPlaces {
  const motorway = elements.some((e) => /^motorway(_link)?$/.test(e.tags?.highway ?? ""));
  const all = elements
    .map((e): RestArea | null => {
      const la = e.lat ?? e.center?.lat;
      const lo = e.lon ?? e.center?.lon;
      const t = e.tags ?? {};
      const kind = kindOf(t);
      if (la === undefined || lo === undefined || !kind) return null;
      const name = t["name:fr"] ?? t.name ?? t.brand ?? t.operator ?? REST_KIND_LABEL[kind];
      return { name, kind, lat: la, lon: lo, distanceKm: distanceKm(lat, lon, la, lo) };
    })
    .filter((a): a is RestArea => a !== null)
    // Sur autoroute, un café à 500 m est de l'autre côté de la barrière : inaccessible.
    .filter((a) => !motorway || a.kind === "rest" || a.kind === "services" || a.kind === "fuel")
    .sort((a, b) => a.distanceKm * WEIGHT[a.kind] - b.distanceKm * WEIGHT[b.kind])
    // Le même lieu est parfois dessiné deux fois dans OpenStreetMap.
    .filter((a, i, l) => l.findIndex((b) => b.kind === a.kind && distanceKm(a.lat, a.lon, b.lat, b.lon) < 0.05) === i);
  if (motorway) return { areas: all.slice(0, MAX_AREAS), motorway };
  const first = all.filter((a, i) => all.findIndex((b) => b.kind === a.kind) === i);
  const rest = all.filter((a) => !first.includes(a));
  return { areas: [...first, ...rest].slice(0, MAX_AREAS).sort((a, b) => a.distanceKm - b.distanceKm), motorway };
}

const around = (m: number, lat: number, lon: number) => `(around:${m},${lat},${lon})`;
const cityPlaces = (at: string) => `
  nwr["amenity"~"^(cafe|restaurant|fast_food)$"]["name"]${at};
  nwr["leisure"="park"]["name"]${at};
  nwr["amenity"="parking"]["access"!~"^(private|customers|no|permit)$"]${at};`;

/** Rapide : la route est-elle une autoroute, et qu'y a-t-il tout près ? */
const nearQuery = (lat: number, lon: number) => `[out:json][timeout:20];
  way["highway"~"^motorway(_link)?$"]${around(40, lat, lon)};out tags 1;
  (${cityPlaces(around(1500, lat, lon))}
  nwr["amenity"="fuel"]${around(3000, lat, lon)};);out center 600;`;

/** Plus lent, seulement si besoin : aires et stations sur autoroute, lieux plus éloignés en campagne. */
const farQuery = (lat: number, lon: number, motorway: boolean) => `[out:json][timeout:20];
  (nwr["highway"~"^(rest_area|services)$"]${around(30000, lat, lon)};
  nwr["amenity"="fuel"]${around(10000, lat, lon)};
  ${motorway ? "" : cityPlaces(around(8000, lat, lon))});out center 600;`;

/** Interroge les serveurs en parallèle et garde la première réponse. */
async function overpass(query: string, signal?: AbortSignal): Promise<OverpassElement[]> {
  const race = new AbortController();
  const stop = () => race.abort();
  signal?.addEventListener("abort", stop);
  const ask = async (url: string) => {
    const res = await fetch(url, { method: "POST", body: new URLSearchParams({ data: query }), signal: race.signal });
    if (!res.ok) throw new Error(`Overpass ${res.status}`);
    const data = (await res.json()) as { elements: OverpassElement[]; remark?: string };
    // Délai dépassé côté serveur : réponse 200 mais incomplète, avec une remarque.
    if (data.remark) throw new Error(data.remark);
    return data.elements;
  };
  try {
    return await Promise.any(SERVERS.map(ask));
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error("Recherche impossible (serveurs OpenStreetMap indisponibles)");
  } finally {
    stop(); // annule les serveurs plus lents
    signal?.removeEventListener("abort", stop);
  }
}

/** Les lieux de pause les plus adaptés autour de la position. */
export async function findRestAreas(
  lat: number,
  lon: number,
  signal?: AbortSignal,
  onPartial?: (places: RestPlaces) => void,
): Promise<RestPlaces> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`; // ~1 km : inutile de redemander à chaque mouvement
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.places;

  const near = await overpass(nearQuery(lat, lon), signal);
  let places = pickPlaces(near, lat, lon);
  if (places.motorway || places.areas.length < MAX_AREAS) {
    onPartial?.(places); // déjà utilisable pendant la recherche plus large
    places = await overpass(farQuery(lat, lon, places.motorway), signal)
      .then((far) => {
        const seen = new Set(near.map((e) => `${e.type}/${e.id}`));
        return pickPlaces([...near, ...far.filter((e) => !seen.has(`${e.type}/${e.id}`))], lat, lon);
      })
      .catch((e) => {
        if (places.areas.length === 0) throw e;
        return places;
      });
  }
  cache.set(key, { at: Date.now(), places });
  return places;
}

/** Itinéraire Google Maps vers un point. */
export const directionsUrl = (lat: number, lon: number) =>
  `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;

/** Recherche de secours si OpenStreetMap ne répond pas. */
export const searchUrl = (lat: number, lon: number) =>
  `https://www.google.com/maps/search/aire+de+repos/@${lat},${lon},12z`;

export type RestState =
  { status: "idle" } | { status: "loading" } | ({ status: "ok" } & RestPlaces) | { status: "error"; message: string };

/** Charge les aires dès que la position est connue (le résultat est prêt quand l'alerte arrive). */
export function useRestAreas(position: { lat: number; lon: number } | null, enabled: boolean): RestState {
  const [state, setState] = useState<RestState>({ status: "idle" });
  const lat = position?.lat;
  const lon = position?.lon;
  useEffect(() => {
    if (!enabled || lat === undefined || lon === undefined) return;
    const ctrl = new AbortController();
    // Différé : pas de setState synchrone dans l'effet.
    const timer = setTimeout(() => setState((s) => (s.status === "ok" ? s : { status: "loading" })), 0);
    findRestAreas(lat, lon, ctrl.signal, (p) => {
      if (p.areas.length && !ctrl.signal.aborted) setState({ status: "ok", ...p });
    })
      .then((places) => setState({ status: "ok", ...places }))
      .catch((e: Error) => {
        if (!ctrl.signal.aborted) setState({ status: "error", message: e.message });
      });
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [lat, lon, enabled]);
  return state;
}
