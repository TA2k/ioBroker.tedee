import type { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import { isUnreachable } from './bridgeStatus';
import { describeBleError } from './bleError';
import type { RetryPolicy } from './retry';

/*
 * PIN management for Tedee locks via the local Bridge API (>= 1.19).
 *
 * Reads all PINs of a lock and mirrors them as states (one channel per PIN plus a JSON list),
 * and creates / updates / deletes PINs on request (sendTo commands, delete button).
 *
 * The PIN code itself is never written to a state or to the log. It only leaves this module as
 * answer of an explicit `getPin` request with `includeCode: true`.
 */

const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** accepted weekday names (en + de), index = bit position (0 = Monday) */
const WEEKDAY_ALIASES = [
  ['mon', 'monday', 'mo', 'montag'],
  ['tue', 'tuesday', 'di', 'dienstag'],
  ['wed', 'wednesday', 'mi', 'mittwoch'],
  ['thu', 'thursday', 'do', 'donnerstag'],
  ['fri', 'friday', 'fr', 'freitag'],
  ['sat', 'saturday', 'sa', 'samstag'],
  ['sun', 'sunday', 'so', 'sonntag'],
];
const PIN_REGEX = /^[0-9]{5,8}$/;
const ALIAS_MAX_BYTES = 32;
/** interval for checking the PIN list for changes made in the Tedee app */
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

/** PIN record without the code */
export interface PinInfo {
  /** PIN id assigned by the lock */
  id: number;
  /** name of the PIN */
  alias: string;
  /** validity start, unix seconds (null = unbounded) */
  startDate: number | null;
  /** validity end, unix seconds (null = unbounded) */
  endDate: number | null;
  /** daily window start, seconds from midnight (null = unbounded) */
  dayStartTime: number | null;
  /** daily window end, seconds from midnight (null = unbounded) */
  dayEndTime: number | null;
  /** bitmask, bit 0 = Monday ... bit 6 = Sunday (null = every day) */
  weekdays: number | null;
}

/** Raw input of a date, time or weekday field */
type RawInput = string | number | Array<string | number> | null | undefined;

/** Fields accepted by createPin / updatePin */
export interface PinInput {
  /** PIN code, 5-8 digits */
  pin?: string | number;
  /** name, max. 32 bytes */
  alias?: string;
  /** date string, unix seconds or ms; null/0 = unbounded */
  startDate?: string | number | null;
  /** date string, unix seconds or ms; null/0 = unbounded */
  endDate?: string | number | null;
  /** "HH:MM" or seconds from midnight; null = unbounded */
  dayStartTime?: string | number | null;
  /** "HH:MM" or seconds from midnight; null = unbounded */
  dayEndTime?: string | number | null;
  /** bitmask or list of days (["Mon", "Sat"] / ["Mo", "Sa"]); null = every day */
  weekdays?: number | Array<string | number> | null;
}

/** Entry of pins.list */
export interface PinListEntry {
  /** PIN id */
  id: number;
  /** name */
  alias: string;
  /** valid right now */
  active: boolean;
  /** ms timestamp, null = unbounded */
  validFrom: number | null;
  /** ms timestamp, null = unbounded */
  validTo: number | null;
  /** "HH:MM" or empty */
  dayStart: string;
  /** "HH:MM" or empty */
  dayEnd: string;
  /** bitmask */
  weekdays: number;
  /** e.g. "Mon,Sat" or "every day" */
  weekdaysText: string;
}

/** Message of a sendTo command */
export interface PinCommand {
  /** lock id, optional if only one lock exists */
  lockId?: string | number;
  /** PIN id (getPin, updatePin, deletePin) */
  pinId?: string | number;
  /** getPin: also return the PIN code */
  includeCode?: boolean;
}

/** PIN record as returned by the bridge */
interface BridgePin {
  /** PIN id */
  id?: number;
  /** name */
  alias?: string;
  /** PIN code (only in GET /lock/{id}/pin/{pinId}) */
  pin?: string;
  /** unix seconds */
  startDate?: number | null;
  /** unix seconds */
  endDate?: number | null;
  /** seconds from midnight */
  dayStartTime?: number | null;
  /** seconds from midnight */
  dayEndTime?: number | null;
  /** bitmask */
  weekdays?: number | null;
}

/** Request body of create / update */
interface PinBody {
  /** PIN code, 5-8 digits */
  pin: string;
  /** name */
  alias: string;
  /** unix seconds, 0 = unbounded */
  startDate: number;
  /** unix seconds, 0 = unbounded */
  endDate: number;
  /** seconds from midnight, 0 = unbounded */
  dayStartTime: number;
  /** seconds from midnight, 0 = unbounded */
  dayEndTime: number;
  /** bitmask, 127 = every day */
  weekdays: number;
}

/** Request to the bridge, `priority` puts it in front of the queue, `retryPolicy` replaces the default retry rule */
export type BridgeRequest = AxiosRequestConfig & { priority?: boolean; retryPolicy?: Partial<RetryPolicy> };

/** PIN alias cache of a lock, shared with lastAction.pinAlias */
export interface PinAliasCache {
  /** version of the PIN list on the lock */
  listVersion: number;
  /** PIN id -> alias */
  aliases: Record<number, string>;
  /** false: bridge without PIN API */
  supported: boolean;
  /** running request */
  loading: Promise<void> | null;
}

/** What the PIN manager needs from the adapter */
export interface TedeeAdapter extends ioBroker.Adapter {
  /** sends a request through the request queue */
  requestClient: (config: BridgeRequest) => Promise<AxiosResponse>;
  /** API version in the URL, e.g. v1.0 */
  apiVersion: string;
  /** api_token header for one request */
  hashedAPIKey: () => string;
  /** PIN alias cache per lock */
  pinCache: Record<string, PinAliasCache>;
}

/** PINs of a registered lock */
interface LockPins {
  /** version of the PIN list on the lock */
  listVersion: number;
  /** PIN id -> PIN */
  pins: Map<number, PinInfo>;
  /** false: bridge without PIN API */
  supported: boolean;
}

/**
 * Error with a message that can be returned to the caller of a sendTo command.
 */
export class PinError extends Error {
  /**
   * @param message message for the caller
   */
  constructor(message: string) {
    super(message);
    this.name = 'PinError';
  }
}

/**
 * Reads and changes the PINs of the registered locks.
 */
export class PinManager {
  /** registered locks */
  readonly locks: Record<string, LockPins> = {};
  /** all bridge requests of this module run one after another */
  private queue: Promise<unknown> = Promise.resolve();
  private checkInterval: ioBroker.Interval | undefined = undefined;

  /**
   * @param adapter the Tedee adapter instance
   */
  constructor(private readonly adapter: TedeeAdapter) {}

  /**
   * Registers a lock for PIN management.
   *
   * @param lockId device id of the lock
   */
  addLock(lockId: string): void {
    if (!this.locks[lockId]) {
      this.locks[lockId] = { listVersion: 0, pins: new Map(), supported: true };
    }
  }

  /**
   * Loads the PINs of all registered locks and starts the periodic change check.
   *
   */
  async start(): Promise<void> {
    for (const lockId of Object.keys(this.locks)) {
      await this.load(lockId, true).catch((e: Error) => {
        // an unreachable bridge is reported once by the adapter, the list is loaded when it is back
        this.adapter.log[isUnreachable(e) ? 'debug' : 'warn'](`PIN management ${lockId}: ${e.message}`);
      });
    }
    this.checkInterval = this.adapter.setInterval(() => {
      for (const lockId of Object.keys(this.locks)) {
        this.load(lockId, false).catch((e: Error) => this.adapter.log.debug(`PIN check ${lockId}: ${e.message}`));
      }
    }, CHECK_INTERVAL_MS);
  }

  /**
   * Runs a function after all previously queued bridge requests of this module.
   *
   * @param fn function to run
   * @returns result of fn
   */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    // the bridge handles one local API request at a time and reads PINs via BLE,
    // parallel PIN requests would only produce 409 / ECONNRESET
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Sends a request to the bridge.
   *
   * @param method HTTP method
   * @param path path below /v1.0
   * @param options request options
   * @param options.data request body
   * @param options.params query parameters
   * @param options.retry true: automatic retries of the HTTP client (GET only)
   * @returns response
   */
  private request(
    method: string,
    path: string,
    options: { data?: object; params?: object; retry?: boolean } = {},
  ): Promise<AxiosResponse> {
    const a = this.adapter;
    const headers: Record<string, string> = { accept: '*/*', api_token: a.hashedAPIKey() };
    if (options.data) {
      headers['Content-Type'] = 'application/json';
    }
    return a.requestClient({
      method,
      url: `http://${a.config.bridgeip}/${a.apiVersion}${path}`,
      headers,
      data: options.data,
      params: options.params,
      // the bridge streams long PIN lists, ~20 s per 100 PINs
      timeout: 2 * 60 * 1000,
      validateStatus: (status: number) => (status >= 200 && status < 300) || status === 304,
      // writes are only repeated after 503 (bridge busy, request not read),
      // a timeout or reset does not prove that nothing changed
      retryPolicy: options.retry
        ? undefined
        : {
            retries: 3,
            retryCondition: (error: AxiosError) => !!error.response && error.response.status === 503,
            retryDelay: () => 1000,
          },
    });
  }

  /**
   * Converts a bridge error into a readable message, never includes the request body.
   *
   * @param error axios error
   * @returns message
   */
  private describeError(error: unknown): string {
    const err = error as AxiosError<Record<string, unknown>> | undefined;
    const status = err?.response?.status;
    const raw = err?.response?.data?.['error-description'];
    const description = typeof raw === 'string' ? raw : '';
    switch (status) {
      case 400:
        return `invalid request${description ? `: ${description}` : ''}`;
      case 404:
        return 'lock or PIN not found';
      case 405:
        return 'lock is disconnected';
      case 406: {
        const reason = describeBleError(err?.response?.data);
        return `lock reported an error${reason ? `: ${reason}` : ''}`;
      }
      case 409:
        return 'another PIN operation is in progress (e.g. Tedee app), please try again later';
      case 503:
        return 'bridge is busy, please try again';
      default:
        return err?.code || err?.message || 'unknown error';
    }
  }

  /**
   * Loads the PIN list (and the details of every PIN) of a lock and updates the states.
   *
   * @param lockId device id of the lock
   * @param force reload even if listVersion is unchanged
   */
  load(lockId: string, force: boolean): Promise<void> {
    return this.enqueue(async () => {
      this.addLock(lockId);
      const lock = this.locks[lockId];
      if (!lock.supported) {
        return;
      }
      let res: AxiosResponse;
      try {
        res = await this.request('get', `/lock/${lockId}/pin`, {
          params: !force && lock.listVersion ? { listVersion: lock.listVersion } : undefined,
          retry: true,
        });
      } catch (error) {
        const status = (error as AxiosError | undefined)?.response?.status;
        if (status === 400 || status === 404) {
          lock.supported = false;
          this.adapter.log.warn(`Lock ${lockId}: bridge does not support the PIN API (Bridge API >= 1.19 required)`);
          return;
        }
        throw new PinError(this.describeError(error));
      }
      if (res.status === 304) {
        await this.updateActive(lockId);
        return;
      }
      const list: BridgePin[] = res.data && Array.isArray(res.data.pins) ? res.data.pins : [];
      const pins = new Map<number, PinInfo>();
      for (const entry of list) {
        if (!entry || entry.id == null) {
          continue;
        }
        try {
          const detail = await this.request('get', `/lock/${lockId}/pin/${entry.id}`, { retry: true });
          pins.set(Number(entry.id), this.toPinInfo(detail.data, entry));
        } catch (error) {
          // keep the PIN with the data of the list, details can be loaded with the next check
          this.adapter.log.debug(`PIN ${entry.id} of lock ${lockId}: ${this.describeError(error)}`);
          pins.set(Number(entry.id), this.toPinInfo({}, entry));
        }
      }
      lock.pins = pins;
      lock.listVersion = Number(res.data && res.data.listVersion) || 0;
      this.updateAliasCache(lockId);
      await this.writeStates(lockId);
      this.adapter.log.info(`Loaded ${pins.size} PINs for lock ${lockId}`);
    });
  }

  /**
   * Builds a PinInfo from a bridge response, the PIN code is dropped.
   *
   * @param detail response of GET /lock/{id}/pin/{pinId}
   * @param entry entry of the PIN list
   * @returns PIN without code
   */
  private toPinInfo(detail: BridgePin, entry: BridgePin): PinInfo {
    /**
     * @param value raw value
     * @returns number, null for unbounded (null or 0)
     */
    const bound = (value: number | null | undefined): number | null =>
      value == null || Number(value) === 0 ? null : Number(value);
    return {
      id: Number(entry.id),
      alias: (detail && detail.alias) || entry.alias || '',
      startDate: bound(detail.startDate),
      endDate: bound(detail.endDate),
      dayStartTime: detail.dayStartTime == null ? null : Number(detail.dayStartTime),
      dayEndTime: detail.dayEndTime == null || Number(detail.dayEndTime) === 0 ? null : Number(detail.dayEndTime),
      weekdays: detail.weekdays == null ? null : Number(detail.weekdays),
    };
  }

  /**
   * Shares the aliases with lastAction.pinAlias, so no second PIN list request is needed.
   *
   * @param lockId device id of the lock
   */
  private updateAliasCache(lockId: string): void {
    const a = this.adapter;
    const lock = this.locks[lockId];
    const aliases: Record<number, string> = {};
    for (const pin of lock.pins.values()) {
      aliases[pin.id] = pin.alias;
    }
    a.pinCache[lockId] = { listVersion: lock.listVersion, aliases, supported: true, loading: null };
  }

  /**
   * Checks whether a PIN is valid right now (date range, weekday, daily window).
   * Uses the time zone of the ioBroker host, which should match the lock.
   *
   * @param pin PIN
   * @param now point in time
   * @returns true if the PIN can be used now
   */
  isActive(pin: PinInfo, now = new Date()): boolean {
    const ts = now.getTime() / 1000;
    if (pin.startDate && ts < pin.startDate) {
      return false;
    }
    if (pin.endDate && ts > pin.endDate) {
      return false;
    }
    const weekday = (now.getDay() + 6) % 7;
    if (pin.weekdays != null && !(pin.weekdays & (1 << weekday))) {
      return false;
    }
    if (pin.dayStartTime || pin.dayEndTime) {
      const seconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
      const start = pin.dayStartTime || 0;
      const end = pin.dayEndTime || 86399;
      if (seconds < start || seconds > end) {
        return false;
      }
    }
    return true;
  }

  /**
   * Formats seconds from midnight as HH:MM.
   *
   * @param seconds seconds from midnight
   * @returns "HH:MM" or empty string
   */
  formatTime(seconds: number | null): string {
    if (seconds == null) {
      return '';
    }
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  /**
   * Formats a weekday bitmask.
   *
   * @param weekdays bitmask
   * @returns e.g. "Mon,Tue" or "every day"
   */
  formatWeekdays(weekdays: number | null): string {
    if (weekdays == null || weekdays === 127) {
      return 'every day';
    }
    return WEEKDAY_NAMES.filter((_, i) => weekdays & (1 << i)).join(',');
  }

  /**
   * Builds the entry of a PIN for pins.list.
   *
   * @param pin PIN
   * @returns JSON entry
   */
  toListEntry(pin: PinInfo): PinListEntry {
    return {
      id: pin.id,
      alias: pin.alias,
      active: this.isActive(pin),
      validFrom: pin.startDate ? pin.startDate * 1000 : null,
      validTo: pin.endDate ? pin.endDate * 1000 : null,
      dayStart: this.formatTime(pin.dayStartTime),
      dayEnd: this.formatTime(pin.dayEndTime),
      weekdays: pin.weekdays == null ? 127 : pin.weekdays,
      weekdaysText: this.formatWeekdays(pin.weekdays),
    };
  }

  /**
   * Creates / updates all PIN states of a lock and removes channels of deleted PINs.
   *
   * @param lockId device id of the lock
   */
  private async writeStates(lockId: string): Promise<void> {
    const a = this.adapter;
    const lock = this.locks[lockId];
    const base = `${lockId}.pins`;
    await a.extendObjectAsync(base, { type: 'channel', common: { name: 'PINs (keypad)' }, native: {} });
    await this.ensureState(`${base}.count`, 'Number of PINs', 'number', 'value', false);
    await this.ensureState(`${base}.listVersion`, 'Version of the PIN list on the lock', 'number', 'value', false);
    await this.ensureState(`${base}.list`, 'All PINs as JSON (without codes)', 'string', 'json', false);
    await this.ensureState(`${base}.refresh`, 'Reload PINs from the lock', 'boolean', 'button', true);

    for (const pin of lock.pins.values()) {
      const p = `${base}.${pin.id}`;
      const entry = this.toListEntry(pin);
      await a.extendObjectAsync(p, { type: 'channel', common: { name: pin.alias || `PIN ${pin.id}` }, native: {} });
      await this.ensureState(`${p}.alias`, 'Name', 'string', 'text', false);
      await this.ensureState(`${p}.active`, 'Valid right now', 'boolean', 'indicator', false);
      await this.ensureState(`${p}.validFrom`, 'Valid from (null = unbounded)', 'number', 'date.start', false);
      await this.ensureState(`${p}.validTo`, 'Valid to (null = unbounded)', 'number', 'date.end', false);
      await this.ensureState(`${p}.dayStart`, 'Daily window start (HH:MM)', 'string', 'text', false);
      await this.ensureState(`${p}.dayEnd`, 'Daily window end (HH:MM)', 'string', 'text', false);
      await this.ensureState(`${p}.weekdays`, 'Weekdays bitmask (1 = Mon ... 64 = Sun)', 'number', 'value', false);
      await this.ensureState(`${p}.weekdaysText`, 'Weekdays', 'string', 'text', false);
      await this.ensureState(`${p}.delete`, 'Delete this PIN from the lock', 'boolean', 'button', true);
      await a.setStateAsync(`${p}.alias`, pin.alias, true);
      await a.setStateAsync(`${p}.active`, entry.active, true);
      await a.setStateAsync(`${p}.validFrom`, entry.validFrom, true);
      await a.setStateAsync(`${p}.validTo`, entry.validTo, true);
      await a.setStateAsync(`${p}.dayStart`, entry.dayStart, true);
      await a.setStateAsync(`${p}.dayEnd`, entry.dayEnd, true);
      await a.setStateAsync(`${p}.weekdays`, entry.weekdays, true);
      await a.setStateAsync(`${p}.weekdaysText`, entry.weekdaysText, true);
    }

    // remove channels of PINs that no longer exist on the lock
    const prefix = `${a.namespace}.${base}.`;
    const channels = await a.getObjectViewAsync('system', 'channel', { startkey: prefix, endkey: `${prefix}香` });
    for (const row of channels.rows || []) {
      const pinId = Number(row.id.substring(prefix.length));
      if (!row.id.substring(prefix.length).includes('.') && !lock.pins.has(pinId)) {
        await a.delObjectAsync(row.id, { recursive: true });
      }
    }

    await a.setStateAsync(`${base}.count`, lock.pins.size, true);
    await a.setStateAsync(`${base}.listVersion`, lock.listVersion, true);
    await a.setStateAsync(`${base}.list`, JSON.stringify(this.getList(lockId)), true);
  }

  /**
   * Creates a state object if needed.
   *
   * @param id state id
   * @param name name
   * @param type type
   * @param role role
   * @param write writable
   */
  private async ensureState(
    id: string,
    name: string,
    type: ioBroker.CommonType,
    role: string,
    write: boolean,
  ): Promise<void> {
    await this.adapter.extendObjectAsync(id, {
      type: 'state',
      common: {
        name,
        type,
        role,
        read: !write || role !== 'button',
        write,
        def: role === 'button' ? false : undefined,
      },
      native: {},
    });
  }

  /**
   * Recalculates the "active" states, called with every poll of the lock status.
   *
   * @param lockId only this lock, default all
   */
  async updateActive(lockId?: string): Promise<void> {
    const ids = lockId ? [lockId] : Object.keys(this.locks);
    for (const id of ids) {
      const lock = this.locks[id];
      if (!lock || !lock.supported || lock.pins.size === 0) {
        continue;
      }
      for (const pin of lock.pins.values()) {
        await this.adapter.setStateChangedAsync(`${id}.pins.${pin.id}.active`, this.isActive(pin), true);
      }
      await this.adapter.setStateChangedAsync(`${id}.pins.list`, JSON.stringify(this.getList(id)), true);
    }
  }

  /**
   * Returns the PIN list of a lock (without codes).
   *
   * @param lockId device id of the lock
   * @returns entries as in pins.list
   */
  getList(lockId: string): PinListEntry[] {
    const lock = this.locks[lockId];
    return lock ? [...lock.pins.values()].map((pin) => this.toListEntry(pin)) : [];
  }

  /**
   * Determines the lock for a command. Without lockId the only lock is used.
   *
   * @param lockId lock id from the message
   * @returns lock id
   */
  private resolveLock(lockId: string | number | undefined): string {
    const ids = Object.keys(this.locks);
    if (lockId == null || lockId === '') {
      if (ids.length === 1) {
        return ids[0];
      }
      throw new PinError(`lockId is required (available: ${ids.join(', ')})`);
    }
    const id = String(lockId);
    if (!this.locks[id]) {
      throw new PinError(`unknown lockId ${id} (available: ${ids.join(', ')})`);
    }
    if (!this.locks[id].supported) {
      throw new PinError(`lock ${id} does not support the PIN API`);
    }
    return id;
  }

  /**
   * Parses the PIN id from a message.
   *
   * @param pinId PIN id
   * @returns PIN id
   */
  private parsePinId(pinId: string | number | undefined): number {
    const id = Number(pinId);
    if (!Number.isInteger(id) || id < 0) {
      throw new PinError('pinId must be a number');
    }
    return id;
  }

  /**
   * Converts a date input to unix seconds, 0 = unbounded.
   *
   * @param value date string, unix seconds, ms or null.
   *   A plain date ("2026-11-30") is local time, start of the day (startDate) or end of the day (endDate).
   * @param field field name for the error message
   * @returns unix seconds
   */
  parseDate(value: RawInput, field: string): number {
    if (value == null || value === '' || value === 0) {
      return 0;
    }
    if (Array.isArray(value)) {
      throw new PinError(`${field}: invalid date`);
    }
    if (typeof value === 'number') {
      // values above 1e11 are milliseconds
      return Math.floor(value > 1e11 ? value / 1000 : value);
    }
    let text = String(value).trim();
    // a plain date means local time: start of the day for startDate, end of the day for endDate
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      text += field === 'endDate' ? 'T23:59:59' : 'T00:00:00';
    }
    const ms = Date.parse(text);
    if (Number.isNaN(ms)) {
      throw new PinError(`${field}: invalid date "${value}"`);
    }
    return Math.floor(ms / 1000);
  }

  /**
   * Converts a time input to seconds from midnight.
   *
   * @param value "HH:MM", "HH:MM:SS" or seconds
   * @param field field name for the error message
   * @returns seconds from midnight, 0 = unbounded
   */
  parseTime(value: RawInput, field: string): number {
    if (value == null || value === '') {
      return 0;
    }
    let seconds = NaN;
    if (Array.isArray(value)) {
      throw new PinError(`${field}: invalid time`);
    }
    if (typeof value === 'number') {
      seconds = value;
    } else {
      const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value).trim());
      if (match) {
        seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] || 0);
      }
    }
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86399) {
      throw new PinError(`${field}: invalid time "${value}", use "HH:MM"`);
    }
    return seconds;
  }

  /**
   * Converts a weekday input to the bitmask.
   *
   * @param value bitmask or list of weekday names / numbers (1 = Monday ... 7 = Sunday)
   * @returns bitmask
   */
  parseWeekdays(value: RawInput): number {
    if (value == null || value === '') {
      return 127;
    }
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 1 || value > 127) {
        throw new PinError('weekdays: bitmask must be 1 ... 127');
      }
      return value;
    }
    const list = Array.isArray(value) ? value : String(value).split(',');
    let mask = 0;
    for (const item of list) {
      let index = -1;
      if (typeof item === 'number') {
        index = item - 1;
      } else {
        const name = String(item).trim().toLowerCase();
        index = WEEKDAY_ALIASES.findIndex((aliases) => aliases.includes(name));
      }
      if (index < 0 || index > 6) {
        throw new PinError(`weekdays: unknown day "${item}"`);
      }
      mask |= 1 << index;
    }
    if (mask === 0) {
      throw new PinError('weekdays: at least one day is required');
    }
    return mask;
  }

  /**
   * Builds and validates the request body for create / update.
   *
   * @param input fields from the message
   * @param current current PIN record (update), contains the code
   * @returns request body
   */
  buildBody(input: PinInput, current?: BridgePin): PinBody {
    const has = (key: keyof PinInput): boolean => Object.prototype.hasOwnProperty.call(input, key);
    const pin = has('pin') ? String(input.pin) : current && current.pin;
    if (!pin || !PIN_REGEX.test(pin)) {
      throw new PinError('pin must be a string of 5 to 8 digits');
    }
    const alias = has('alias') ? String(input.alias || '') : (current && current.alias) || '';
    if (Buffer.byteLength(alias, 'utf8') > ALIAS_MAX_BYTES) {
      throw new PinError(`alias is too long (max. ${ALIAS_MAX_BYTES} bytes)`);
    }
    /**
     * @param key field
     * @param parse parser for new values
     * @param fallback value if neither given nor present
     * @returns value
     */
    const value = (
      key: 'startDate' | 'endDate' | 'dayStartTime' | 'dayEndTime' | 'weekdays',
      parse: (value: RawInput) => number,
      fallback: number,
    ): number => {
      if (has(key)) {
        return parse(input[key]);
      }
      const old = current && current[key];
      return old == null ? fallback : Number(old);
    };
    const body: PinBody = {
      pin,
      alias,
      startDate: value('startDate', (v) => this.parseDate(v, 'startDate'), 0),
      endDate: value('endDate', (v) => this.parseDate(v, 'endDate'), 0),
      dayStartTime: value('dayStartTime', (v) => this.parseTime(v, 'dayStartTime'), 0),
      dayEndTime: value('dayEndTime', (v) => this.parseTime(v, 'dayEndTime'), 0),
      weekdays: value('weekdays', (v) => this.parseWeekdays(v), 127),
    };
    if (body.startDate && body.endDate && body.endDate <= body.startDate) {
      throw new PinError('endDate must be after startDate');
    }
    if (body.dayStartTime && body.dayEndTime && body.dayEndTime < body.dayStartTime) {
      throw new PinError('dayEndTime must not be before dayStartTime');
    }
    return body;
  }

  /**
   * Handles a sendTo command.
   *
   * @param command getPins | getPin | createPin | updatePin | deletePin | refreshPins
   * @param message message object
   * @returns answer for the caller
   */
  async handleCommand(command: string, message: unknown): Promise<object> {
    const msg: PinCommand & PinInput = message && typeof message === 'object' ? message : {};
    const lockId = this.resolveLock(msg.lockId);
    switch (command) {
      case 'getPins':
        return { lockId, pins: this.getList(lockId) };

      case 'getPin': {
        const pinId = this.parsePinId(msg.pinId);
        const res = await this.enqueue(() =>
          this.request('get', `/lock/${lockId}/pin/${pinId}`, { retry: true }),
        ).catch((error: unknown) => {
          throw new PinError(this.describeError(error));
        });
        const result: PinListEntry & { pin?: string } = this.toListEntry(
          this.toPinInfo(res.data, { id: pinId, alias: '' }),
        );
        if (msg.includeCode === true) {
          result.pin = res.data.pin;
        }
        return { lockId, pin: result };
      }

      case 'createPin': {
        const body = this.buildBody(msg);
        const res = await this.enqueue(() => this.request('post', `/lock/${lockId}/pin`, { data: body })).catch(
          (error: unknown) => {
            throw new PinError(this.describeError(error));
          },
        );
        const pinId = res.data && res.data.id;
        this.adapter.log.info(`Lock ${lockId}: PIN "${body.alias}" created (id ${pinId})`);
        await this.load(lockId, true);
        return { lockId, pinId };
      }

      case 'updatePin': {
        const pinId = this.parsePinId(msg.pinId);
        await this.enqueue(async () => {
          const current = await this.request('get', `/lock/${lockId}/pin/${pinId}`, { retry: true });
          const body = this.buildBody(msg, current.data);
          await this.request('put', `/lock/${lockId}/pin/${pinId}`, { data: body });
        }).catch((error: unknown) => {
          throw error instanceof PinError ? error : new PinError(this.describeError(error));
        });
        this.adapter.log.info(`Lock ${lockId}: PIN ${pinId} updated`);
        await this.load(lockId, true);
        return { lockId, pinId };
      }

      case 'deletePin': {
        const pinId = this.parsePinId(msg.pinId);
        await this.deletePin(lockId, pinId);
        return { lockId, pinId };
      }

      case 'refreshPins':
        await this.load(lockId, true);
        return { lockId, pins: this.getList(lockId) };

      default:
        throw new PinError(`unknown command ${command}`);
    }
  }

  /**
   * Deletes a PIN from the lock and reloads the list.
   *
   * @param lockId device id of the lock
   * @param pinId PIN id
   */
  private async deletePin(lockId: string, pinId: number): Promise<void> {
    await this.enqueue(() => this.request('delete', `/lock/${lockId}/pin/${pinId}`)).catch((error: unknown) => {
      throw new PinError(this.describeError(error));
    });
    this.adapter.log.info(`Lock ${lockId}: PIN ${pinId} deleted`);
    await this.load(lockId, true);
  }

  /**
   * Handles writes to pins.refresh and pins.<id>.delete.
   *
   * @param lockId device id of the lock
   * @param rest id parts after "<lockId>.pins"
   */
  async handleStateChange(lockId: string, rest: string[]): Promise<void> {
    try {
      if (rest.length === 1 && rest[0] === 'refresh') {
        await this.load(this.resolveLock(lockId), true);
      } else if (rest.length === 2 && rest[1] === 'delete') {
        await this.deletePin(this.resolveLock(lockId), this.parsePinId(rest[0]));
      }
    } catch (error) {
      this.adapter.log.warn(`PIN management: ${(error as Error).message}`);
    }
  }
}
