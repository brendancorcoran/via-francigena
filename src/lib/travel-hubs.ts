import { dataUrl } from "./paths";
import { fetchJson } from "../runtime/fetch";

export type HubPlace = {
  name: string;
  /** Short practical note (transfer hint, bus number, etc.). */
  note?: string;
  /** IATA or other code when applicable (airports). */
  code?: string;
};

export type TownTravel = {
  railway?: HubPlace;
  airport?: HubPlace;
  /** Free-form tip — supersedes / replaces stage.transport display when set. */
  tip?: string;
};

export type TravelHubsFile = {
  /** ISO date when hubs were last verified against public timetables/operator pages. */
  verified_at?: string;
  towns: Record<string, TownTravel>;
};

let cache: TravelHubsFile | null = null;

export async function getTravelHubs(signal?: AbortSignal): Promise<TravelHubsFile> {
  if (cache) return cache;
  try {
    cache = await fetchJson<TravelHubsFile>(dataUrl("data/travel-hubs.json"), { signal });
  } catch {
    cache = { towns: {} };
  }
  return cache;
}

export function townTravel(
  hubs: TravelHubsFile | null | undefined,
  town: string | undefined | null,
): TownTravel | undefined {
  if (!hubs || !town) return undefined;
  return hubs.towns[town];
}

/** Clear module cache (tests / HMR). */
export function resetTravelHubsCache(): void {
  cache = null;
}
