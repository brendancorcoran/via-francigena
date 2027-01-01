/**
 * Follow-page day focus + progress from stages.json (no hard-coded totals).
 */
import { WALK_END_ISO, WALK_START_ISO } from "./site-config";
import { isArrivalDay, nonWalkingLabel } from "./stage-kind";
import type { Stage } from "./types";

export type FollowPhase = "pre" | "during" | "post";

export type FollowFocus = {
  phase: FollowPhase;
  /** Card shown at the top of Follow. */
  cardStage: Stage;
  /** Stage the Map "Today" control / Show on map should focus. */
  mapStage: Stage;
  daysUntilStart: number | null;
};

export type WalkProgress = {
  walkingStageNumber: number;
  walkingStagesTotal: number;
  kmDone: number;
  kmTotal: number;
  kmDoneDisplay: number;
  kmTotalDisplay: number;
  ratio: number;
  label: string;
};

function firstWalkingStage(stages: Stage[]): Stage {
  return stages.find((s) => !s.rest) || stages[0];
}

function lastStage(stages: Stage[]): Stage {
  return stages[stages.length - 1];
}

function stageForDate(stages: Stage[], iso: string): Stage | undefined {
  return stages.find((s) => s.date === iso);
}

/** Format km for display: 1085.8 → "1,086". */
export function formatKmDisplay(km: number): string {
  return Math.round(km).toLocaleString("en-GB");
}

/** Resolve pre / during / post focus for a calendar day. */
export function resolveFollowFocus(stages: Stage[], todayIso: string): FollowFocus {
  const walking1 = firstWalkingStage(stages);
  const end = lastStage(stages);

  if (todayIso < WALK_START_ISO) {
    const a = Date.parse(`${todayIso}T12:00:00Z`);
    const b = Date.parse(`${WALK_START_ISO}T12:00:00Z`);
    const daysUntilStart = Math.ceil((b - a) / 86_400_000);
    return {
      phase: "pre",
      cardStage: walking1,
      mapStage: walking1,
      daysUntilStart,
    };
  }

  if (todayIso > WALK_END_ISO) {
    return {
      phase: "post",
      cardStage: end,
      mapStage: end,
      daysUntilStart: null,
    };
  }

  const today =
    stageForDate(stages, todayIso) || stages.find((s) => s.date >= todayIso) || end;
  return {
    phase: "during",
    cardStage: today,
    mapStage: today,
    daysUntilStart: null,
  };
}

/**
 * Progress through walking stages for `todayIso`.
 * Walking day N counts that stage's km; rest/arrival use completed walking stages only.
 */
export function computeWalkProgress(stages: Stage[], todayIso: string): WalkProgress {
  const walking = stages.filter((s) => !s.rest);
  const kmTotal = walking.reduce((sum, s) => sum + (s.distance || 0), 0);
  const walkingStagesTotal = walking.length;

  let doneWalking: Stage[];
  if (todayIso < WALK_START_ISO) {
    doneWalking = [];
  } else if (todayIso > WALK_END_ISO) {
    doneWalking = walking;
  } else {
    const todayEntry = stageForDate(stages, todayIso);
    if (todayEntry && !todayEntry.rest) {
      doneWalking = walking.filter((s) => s.date <= todayIso);
    } else {
      doneWalking = walking.filter((s) => s.date < todayIso);
    }
  }

  const walkingStageNumber = doneWalking.length;
  const kmDone = doneWalking.reduce((sum, s) => sum + (s.distance || 0), 0);
  const kmDoneDisplay = Math.round(kmDone);
  const kmTotalDisplay = Math.round(kmTotal);
  const ratio = kmTotal > 0 ? Math.min(1, kmDone / kmTotal) : 0;
  const label = `Stage ${walkingStageNumber} of ${walkingStagesTotal} · ${formatKmDisplay(kmDone)} of ${formatKmDisplay(kmTotal)} km`;

  return {
    walkingStageNumber,
    walkingStagesTotal,
    kmDone,
    kmTotal,
    kmDoneDisplay,
    kmTotalDisplay,
    ratio,
    label,
  };
}

/** Parish-style day-list label: "Stage N: A → B" / "Arrival — place" / "Rest day — place". */
export function followDayLabel(stage: Stage): string {
  if (stage.rest) {
    const kind = nonWalkingLabel(stage) || (isArrivalDay(stage) ? "Arrival" : "Rest day");
    return `${kind} — ${stage.start}`;
  }
  return `Stage ${stage.id}: ${stage.start} → ${stage.end}`;
}

/** Overnight blurb when accommodation data exists. */
export function overnightBlurb(stage: Stage): string | null {
  if (!stage.accommodation?.length) return null;
  const town = stage.end || stage.start;
  if (!town) return null;
  return `Overnight in ${town}`;
}
