import type { Stage } from "./types";

export interface Milestone {
  id: string;
  label: string;
  /** Stage id used for flyTo / linking */
  stageId: string;
  lat: number;
  lon: number;
  /** Use end coordinates of the stage when true */
  useEnd?: boolean;
}

/** Overview-zoom hero pins (shown when map zoom < 8.5). */
export const MILESTONES: Milestone[] = [
  { id: "aigle", label: "Aigle", stageId: "1", lat: 46.3172, lon: 6.9675 },
  {
    id: "gsb",
    label: "Great St Bernard",
    stageId: "5",
    lat: 45.869,
    lon: 7.1706,
    useEnd: true,
  },
  { id: "ivrea", label: "Ivrea", stageId: "11", lat: 45.4669, lon: 7.8746, useEnd: true },
  { id: "pavia", label: "Pavia", stageId: "18", lat: 45.1847, lon: 9.1582, useEnd: true },
  { id: "piacenza", label: "Piacenza", stageId: "21", lat: 45.0526, lon: 9.693, useEnd: true },
  { id: "pontremoli", label: "Pontremoli", stageId: "27", lat: 44.376, lon: 9.8858, useEnd: true },
  { id: "lucca", label: "Lucca", stageId: "32", lat: 43.843, lon: 10.507, useEnd: true },
  { id: "siena", label: "Siena", stageId: "38", lat: 43.3188, lon: 11.3306, useEnd: true },
  { id: "viterbo", label: "Viterbo", stageId: "45", lat: 42.4174, lon: 12.1067, useEnd: true },
  { id: "rome", label: "Rome", stageId: "50", lat: 41.90224, lon: 12.45726, useEnd: true },
];

export const OVERVIEW_ZOOM = 8.5;

export function resolveMilestones(stages: Stage[]): Milestone[] {
  return MILESTONES.map((m) => {
    const stage = stages.find((s) => String(s.id) === m.stageId);
    if (!stage) return m;
    if (m.useEnd) {
      return { ...m, lat: stage.endLat, lon: stage.endLon };
    }
    return { ...m, lat: stage.lat, lon: stage.lon };
  });
}
