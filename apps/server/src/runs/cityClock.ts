import type { CityClient } from '../city/cityClient.ts';
import type { Database } from '../db/database.ts';

interface Reading {
  cityTime: number;
  realTime: number;
  msPerMinute: number;
}

const REFRESH_MS = 30_000;
const DHAKA_OFFSET_MS = 6 * 3_600_000;

/** City time without asking the city each time: one reading, moved forward at the run's speed. */
export class CityClock {
  private readonly db: Database;
  private readonly city: CityClient;
  private readonly readings = new Map<string, Reading>();

  constructor(db: Database, city: CityClient) {
    this.db = db;
    this.city = city;
  }

  async now(runUid: string): Promise<string> {
    let reading = this.readings.get(runUid);
    if (!reading || Date.now() - reading.realTime > REFRESH_MS) {
      const { run_id, seconds_per_minute } = (await this.db.query('SELECT run_id, seconds_per_minute FROM runs WHERE run_uid = $1', [runUid])).rows[0];
      const cityTime = Date.parse((await this.city.run(run_id)).at);
      reading = { cityTime, realTime: Date.now(), msPerMinute: (seconds_per_minute ?? 9) * 1000 };
      // Until RUN_STARTED is handled, the speed is only a guess, so it isn't kept.
      if (seconds_per_minute) this.readings.set(runUid, reading);
    }
    return toCityTime(reading.cityTime + ((Date.now() - reading.realTime) / reading.msPerMinute) * 60_000);
  }
}

/** Written the way the city writes it, such as 2027-01-01T23:10:00+06:00. */
export function toCityTime(time: number | Date): string {
  return `${new Date(Number(time) + DHAKA_OFFSET_MS).toISOString().slice(0, 19)}+06:00`;
}

export function addMinutes(at: string, minutes: number): string {
  return toCityTime(Date.parse(at) + minutes * 60_000);
}
