// The sources the bench reads, through the capability registry (design section 14). Each accessor gives the source's implementation while it is
// available, else undefined; the bench then works without it (an empty list), as it does today when njsPC has no such data. A host without a
// registry (the tests' stand-in) gets the same functions from the host API's data group, so the plugin's code paths are the same either way.
//
// What does not go through the registry, on purpose: the settings snapshots (host().config), njsPC's shared pure functions (host().shared: the
// cycle count and the range control), timers, the network and the backup list. They are the host's services, not data sources.
import type { LocalSwgEntry, ProjectionPoint } from '../../../controller/plugins/HostApi';
import type { ChlorinatorOutputHour } from '../../../controller/ChlorinatorLog';
import type { PoolMathArchiveEntry } from '../../../controller/PoolMathArchive';
import { host } from './host';
import { waterLog } from './AutoSwgBenchWater';
import { benchForecastLog } from './AutoSwgBenchForecast';

export interface PoolMathSource {
    entries(): PoolMathArchiveEntry[];
    fcReadings(): { ts: Date; value: number }[];
    cyaReadings(): { ts: Date; value: number }[];
    stabilizerAdditions(gallons?: number): { ts: Date; grams: number; ppm: number }[];
    saltAdditions(): { ts: Date; pounds: number }[];
    saltAdditionPpm(pounds: number, gallons: number): number;
    chlorineAdditions(): { ts: Date; percent: number; ml: number }[];
    swgEvents(): { ts: Date; ppmPerDay: number; hrs: number; pct: number }[];
}
export interface ChlorinatorSource {
    firstId(): number | undefined;
    outputHours(days: number, now: number, id: number, firstId?: number): ChlorinatorOutputHour[];
    powerEvents(days: number, now: number, id: number): { t: string; id: number; on: boolean }[];
}
export interface HoursSource<T> { hours(from: number, to: number): T[]; }
export interface SaltSource { daily(days: number): { date: string; median: number; min: number; max: number; count: number }[]; }
export interface SwgHistorySource { records(): any[]; toLocal(records: any[]): LocalSwgEntry[]; }
export interface BuiltInProjection { points(days: number): ProjectionPoint[]; }
export interface WaterLogSource { list(): any[]; }
// njsPC's level sensor: one scheduled reading per local day against the mark (see AutoSwgBenchWater.ts SensorLevel), and its hourly medians.
export interface LevelSource { daily(from: number, to: number): any[]; hours?(from: number, to: number): any[]; }
export interface ForecastSource { at(asOf: number): any; latest(): any; status(): any; refresh(lat: number | undefined, lon: number | undefined, now: number): Promise<void>; }

// A capability's implementation from the registry, or the stand-in when the host has no registry.
function viaRegistry<T>(id: string, standIn: () => T | undefined): T | undefined {
    const h = host();
    if (!h.registry) return standIn();
    return h.registry.get<T>(id, '1.0');
}
const d = () => host().data;

export const poolMathSource = () => viaRegistry<PoolMathSource>('source.poolmath.log', () => ({
    entries: () => d().poolMathEntries(), fcReadings: () => d().fcReadings(), cyaReadings: () => d().cyaReadings(),
    stabilizerAdditions: (g?: number) => d().stabilizerAdditions(g), saltAdditions: () => d().saltAdditions(),
    saltAdditionPpm: (p: number, g: number) => d().saltAdditionPpm(p, g), chlorineAdditions: () => d().chlorineAdditions(), swgEvents: () => d().swgEvents()
}));
export const chlorinatorSource = () => viaRegistry<ChlorinatorSource>('source.chlorinator.log', () => ({
    firstId: () => host().config.firstChlorinatorId(),
    outputHours: (days: number, now: number, id: number, firstId?: number) => d().chlorinatorOutputHours(days, now, id, firstId),
    powerEvents: (days: number, now: number, id: number) => d().chlorinatorPowerEvents(days, now, id)
}));
const hours = <T>(id: string, fn: ((a: number, b: number) => T[]) | undefined) => viaRegistry<HoursSource<T>>(id, () => fn ? { hours: fn } : undefined);
export const weatherSource = () => hours<any>('source.weather.hours', d().weatherHours);
export const waterTempSource = () => hours<any>('source.waterTemp.hours', d().waterTempHours);
export const pumpSource = () => hours<any>('source.pump.hours', d().pumpHours);
export const solarTempSource = () => hours<any>('source.solarTemp.hours', d().sensorHours);
export const saltSource = () => viaRegistry<SaltSource>('source.salt.daily', () => ({ daily: (days: number) => d().saltDaily(days) }));
export const swgHistorySource = () => viaRegistry<SwgHistorySource>('source.swg.history', () => ({ records: () => d().swgHistory(), toLocal: (r: any[]) => d().toLocalSwgEntries(r) }));
export const builtInProjection = () => viaRegistry<BuiltInProjection>('model.fc.swgAssist', () => ({ points: (days: number) => d().projectionPoints(days) }));

// The plugin's own sources (provided in modules.ts with these same implementations).
export const WATER_LOG_IMPL: WaterLogSource = { list: () => waterLog.list() };
export const FORECAST_IMPL: ForecastSource = {
    at: (asOf: number) => benchForecastLog.at(asOf), latest: () => benchForecastLog.read().slice(-1)[0], status: () => benchForecastLog.status(),
    refresh: (lat: number | undefined, lon: number | undefined, now: number) => benchForecastLog.refresh(lat, lon, now)
};
export const waterLogSource = () => viaRegistry<WaterLogSource>('source.waterLog', () => WATER_LOG_IMPL);
// Only through the registry: a host without one has no level sensor.
export const levelSource = () => viaRegistry<LevelSource>('source.level.daily', () => undefined);
export const forecastSource = () => viaRegistry<ForecastSource>('source.weather.forecast', () => FORECAST_IMPL);

// Which sources are available now, for the scoreboard's coverage note.
export function sourcesAvailable(): { [id: string]: boolean } {
    return {
        poolMath: !!poolMathSource(), chlorinator: !!chlorinatorSource(), weather: !!weatherSource(), waterTemp: !!waterTempSource(), pump: !!pumpSource(), solarTemp: !!solarTempSource(),
        salt: !!saltSource(), forecast: !!forecastSource(), waterLog: !!waterLogSource(), level: !!levelSource()
    };
}
