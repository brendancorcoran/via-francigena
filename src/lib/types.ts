export interface Accommodation {
  address: string;
  contact: string;
  cost: string;
  notes: string;
}

export interface Stage {
  id: string;
  date: string;
  title: string;
  start: string;
  end: string;
  rest: boolean;
  lat: number;
  lon: number;
  endLat: number;
  endLon: number;
  distance: number;
  distanceMiles: number;
  difficulty: string;
  ascent: number;
  descent: number;
  accommodation: Accommodation[];
  transport: string;
  notes: string;
}

export interface RouteStats {
  totalKm: number;
  totalMiles: number;
  walkingStages: number;
  /** Mid-route rest days only (excludes Arrival). */
  restDays: number;
  /** Arrival day(s) — currently id A. */
  arrivalDays: number;
  totalEntries: number;
  startDate: string;
  endDate: string;
  startLabel: string;
  endLabel: string;
  /** e.g. "50 walking stages, an arrival day and 9 rest days — 60 days from …" */
  scheduleClause: string;
}

export interface StageLineProperties {
  id: string;
  title: string;
  date?: string;
  start?: string;
  end?: string;
  difficulty?: string;
  distance_km?: number;
  ascent?: number;
  descent?: number;
  elevations?: number[];
  distances_m?: number[];
  distance_m?: number;
  fallback?: boolean;
}
