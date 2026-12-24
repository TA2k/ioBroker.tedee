/*
 * Created with @iobroker/create-adapter v2.5.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import * as utils from '@iobroker/adapter-core';
import axios, { type AxiosError, type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { describeBleError } from './lib/bleError';
import { isUnreachable } from './lib/bridgeStatus';
import { COMMANDS, HELP } from './lib/help';
import {
  BRIDGE_FIELDS,
  DEVICE_FIELDS,
  DEVICE_TYPES,
  type FieldDef,
  genericField,
  IGNORED_KEYS,
  OBSOLETE_STATES,
  SETTINGS_FIELDS,
} from './lib/objects';
import { type BridgeRequest, type PinAliasCache, PinError, PinManager } from './lib/pinManager';
import { RequestQueue } from './lib/requestQueue';
import { exponentialDelay, type RetryPolicy, sendWithRetry } from './lib/retry';

/** Device of GET /lock */
interface BridgeDevice {
  id: number | string;
  name?: string;
  type?: number;
  [key: string]: unknown;
}

/** Webhook body of the bridge */
interface WebhookBody {
  event?: string;
  data?: Record<string, unknown>;
}

/** Callback registration of GET /callback */
interface BridgeCallback {
  id: number;
  url: string;
}

/** Lock states after which the lock is open (remote.open = true) */
const OPEN_STATES = [2, 3, 7, 8, 255];
/** Lock state "locked" (remote.open = false) */
const LOCKED_STATE = 6;
/** Lock states while the motor is running: 4 = unlocking, 5 = locking */
const MOVING_STATES = [4, 5];

class Tedee extends utils.Adapter {
  /** devices of GET /lock whose objects were set up in this run */
  private readonly setupDone = new Set<string>();
  private readonly userAgent: string;
  readonly apiVersion = 'v1.0';
  /** objects created/updated in this adapter run */
  private readonly knownObjects = new Set<string>();
  private readonly httpClient: AxiosInstance;
  private readonly requestQueue = new RequestQueue();
  /** null = not known yet */
  private bridgeReachable: boolean | null = null;
  /** running recovery after the bridge was unreachable */
  private recovering: Promise<void> | null = null;
  private updateTimeout: ioBroker.Timeout | undefined | null = null;
  private refreshTimeout: ioBroker.Timeout | undefined | null = null;
  private bridgeInfoTimeout: ioBroker.Timeout | undefined | null = null;
  /** time of the last GET /bridge */
  private lastBridgeInfo = 0;
  /** polls in a row rejected with 401 */
  private tokenErrors = 0;
  private isUnloading = false;
  private readonly pinManager: PinManager;
  private callbackHost: string | undefined;
  private webhookPort: number | undefined;
  private webhookServer: http.Server | undefined;
  /** true: the bridge accepted the webhook, false: it is registered again after the next poll */
  private webhookRegistered = false;
  /** running registration */
  private registering: Promise<void> | null = null;
  /** the failed registration was reported, repetitions only log at debug level */
  private webhookErrorLogged = false;
  /** the PIN lists of the locks known at start are loaded by the PIN manager itself */
  private pinManagerStarted = false;
  /** time of the first webhook of this run */
  private firstWebhook: number | undefined;
  /**
   * Webhook "source" values of lock-status-changed events.
   *
   * Note: not documented in the Bridge API. Values determined with a Lock PRO,
   * Keypad PRO and Bridge FW 2.2.48155. Unknown values are kept as raw number.
   */
  private readonly actionSources: Record<number, string> = {
    0: 'Manual (turned by hand)',
    1: 'Button',
    2: 'App / cloud API',
    7: 'Auto pull spring',
    10: 'Keypad',
    18: 'Local Bridge API (e.g. ioBroker)',
    20: 'Auto pull spring (local Bridge API)',
    22: 'Keypad (pull spring)',
    23: 'Fingerprint',
    24: 'Fingerprint (pull spring)',
  };
  /** sources whose user_id is the PIN id on the lock */
  private readonly pinSources = [10, 22];
  /** PIN alias cache per lock */
  readonly pinCache: Record<string, PinAliasCache> = {};
  /** time of the last lastAction update per lock */
  private readonly lastActionTime: Record<string, number> = {};
  /** last lock state reported by a webhook, per lock */
  private readonly lastLockState: Record<string, number> = {};
  /** last position reported by the bridge per lock: true = open, false = locked */
  private readonly lastOpen: Record<string, boolean | undefined> = {};
  /** locks that accepted a remote.open command and have not reported the new position yet */
  private readonly pendingOpen = new Set<string>();

  /**
   * @param options adapter options
   */
  public constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({
      ...options,
      name: 'tedee',
    });

    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));
    this.on('message', this.onMessage.bind(this));
    this.userAgent = `ioBroker v${this.version}`;

    this.httpClient = axios.create({
      withCredentials: true,
      headers: { 'user-agent': this.userAgent },
      timeout: 3 * 60 * 1000, //3min client timeout
      // Node >= 19 keeps HTTP connections alive by default. The bridge closes idle
      // connections, so the next request on a reused socket failed with ECONNRESET. Lock and PIN
      // commands are not retried, they failed completely. One connection per request avoids this.
      httpAgent: new http.Agent({ keepAlive: false }),
    });
    this.pinManager = new PinManager(this);
  }

  /**
   * Default retry rule: repeat on 405-599 and network errors, not after a timeout.
   * Lock commands (lock/unlock/pull) and PIN changes set their own rule per request
   * (retryPolicy), a 405/406 or a timeout after a command does not prove the motor did not move.
   */
  private readonly defaultRetry: RetryPolicy = {
    retries: 3,
    retryCondition: (error) =>
      error.code !== 'ECONNABORTED' &&
      (!error.response || (error.response.status >= 405 && error.response.status <= 599)),
    // 503 = bridge busy, it asks for "Retry-After: 1"
    retryDelay: (attempt, error) => (error.response?.status === 503 ? 1000 : exponentialDelay(attempt, error)),
  };

  /**
   * Logs a repetition and calculates a new token for it (the token contains a timestamp).
   *
   * @param _attempt repetition, counts from 1
   * @param err error of the previous attempt
   * @param cfg request of the next attempt
   */
  private onRetry(_attempt: number, err: AxiosError, cfg: AxiosRequestConfig): void {
    if (err.response && err.response.status === 503) {
      // bridge busy (e.g. Tedee app or another system), normal operation
      this.log.debug(`Bridge busy, retrying ${cfg.url} in 1 s`);
    } else if (err.response) {
      this.log.warn(`Retrying request to ${cfg.url} after ${err.response.status} ${err.response.statusText}`);
    } else if (isUnreachable(err) || err.code === 'ECONNRESET') {
      // unreachable: reported once by setBridgeReachable(); reset: the busy bridge dropped a
      // waiting connection (Bridge API 1.20), normal operation like 503
      this.log.debug(`Retrying request to ${cfg.url} after ${err.code}`);
    } else {
      this.log.warn(`Retrying request to ${cfg.url} after ${err.code}`);
    }
    if (cfg.headers) {
      cfg.headers = { ...cfg.headers, api_token: this.hashedAPIKey() };
    }
  }

  /**
   * Sends a request to the bridge through the request queue.
   * The bridge handles one request at a time and rejects parallel connections
   * with 503. All requests (polling, commands, PINs, webhooks) go through one queue,
   * commands (config.priority) are served first.
   *
   * @param config request
   * @returns response
   */
  readonly requestClient = (config: BridgeRequest): Promise<AxiosResponse> => {
    const { priority, retryPolicy, ...request } = config;
    const policy = { ...this.defaultRetry, ...retryPolicy };
    return this.requestQueue
      .run(
        () =>
          sendWithRetry(
            (req) => this.httpClient(req),
            request,
            policy,
            (attempt, err, cfg) => this.onRetry(attempt, err, cfg),
          ),
        priority,
      )
      .then(
        (res) => {
          this.setBridgeReachable(true);
          return res;
        },
        (error: AxiosError) => {
          if (isUnreachable(error)) {
            this.setBridgeReachable(false, error);
          }
          throw error;
        },
      );
  };

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  private async onReady(): Promise<void> {
    // Reset the connection indicator during startup
    await this.setState('info.connection', false, true);
    if (this.config.interval < 1) {
      this.log.info('Set interval to minimum 1');
      this.config.interval = 1;
    }
    if (this.config.interval > 2147483647) {
      this.log.info('Set interval to maximum 2147483647');
      this.config.interval = 2147483647;
    }
    if (!this.config.bridgeip || !this.config.token) {
      this.log.error('Please set Ip and bridge token in the instance settings');
      return;
    }

    // only commands are needed, the adapter's own status states are not subscribed
    this.subscribeStates('*.remote.*');
    this.subscribeStates('*.pins.*');
    await this.migrateObjects();
    await this.getDeviceList();
    await this.sleep(1500);
    await this.startWebhooks();
    this.scheduleUpdate();
    if (this.config.pinManagement) {
      this.pinManagerStarted = true;
      this.pinManager.start().catch((e: Error) => this.log.warn(`PIN management: ${e.message}`));
    } else {
      await this.removePinObjects();
    }
  }

  /**
   * Removes the pins channels if PIN management is switched off.
   *
   */
  private async removePinObjects(): Promise<void> {
    const prefix = `${this.namespace}.`;
    const channels = await this.getObjectViewAsync('system', 'channel', {
      startkey: prefix,
      endkey: `${prefix}\u9999`,
    });
    for (const row of channels.rows || []) {
      if (/^[^.]+\.pins$/.test(row.id.substring(prefix.length))) {
        await this.delObjectAsync(row.id, { recursive: true });
      }
    }
  }

  /**
   * Handles sendTo commands (PIN management).
   *
   * @param obj message
   */
  private async onMessage(obj: ioBroker.Message): Promise<void> {
    if (!obj || !obj.command) {
      return;
    }
    /**
     * @param result answer for the caller
     */
    const reply = (result: object): void => {
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, result, obj.callback);
      }
    };
    if (obj.command === 'help') {
      reply({ help: HELP, commands: COMMANDS });
      return;
    }
    const commands = ['getPins', 'getPin', 'createPin', 'updatePin', 'deletePin', 'refreshPins'];
    if (!commands.includes(obj.command)) {
      reply({ error: `unknown command ${obj.command}` });
      return;
    }
    if (!this.config.pinManagement) {
      reply({ error: 'PIN management is disabled in the instance settings' });
      return;
    }
    try {
      reply(await this.pinManager.handleCommand(obj.command, obj.message));
    } catch (error) {
      // only the error message is returned/logged, never the request (it may contain the PIN code)
      const message = error instanceof PinError ? error.message : `internal error: ${(error as Error).message}`;
      this.log.warn(`${obj.command}: ${message}`);
      reply({ error: message });
    }
  }

  /**
   * Schedules the next backup poll of all locks.
   *
   * Note: setTimeout chain instead of setInterval. The bridge handles only one
   * local API request at a time, so a new poll must not start before the previous
   * one (incl. retries, up to 3 min timeout) has finished.
   *
   */
  private scheduleUpdate(): void {
    if (this.isUnloading) {
      return;
    }
    this.updateTimeout && this.clearTimeout(this.updateTimeout);
    this.updateTimeout = this.setTimeout(async () => {
      this.updateTimeout = null;
      await this.updateDevices();
      this.scheduleUpdate();
    }, this.config.interval * 1000);
  }

  /**
   * Determines the address the bridge uses to reach the webhook server.
   * Order: instance setting "callbackHost" -> first non-internal IPv4 of this system.
   * IPv6 addresses are wrapped in brackets so they can be used inside a URL.
   *
   * Note: this.host is the ioBroker host *name* (e.g. "iobroker"), which the
   * bridge usually cannot resolve. Webhooks were registered but never delivered.
   *
   * @returns host part for the callback URL or null if none was found
   */
  private getCallbackHost(): string | null {
    const configured = (this.config.callbackHost || '').toString().trim();
    if (configured) {
      if (configured.includes(':') && !configured.startsWith('[')) {
        return `[${configured}]`;
      }
      return configured;
    }
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const addr of interfaces[name] || []) {
        // Node 18.0-18.3 reports family as number 4, later versions as 'IPv4'
        const family = String(addr.family);
        const isV4 = family === 'IPv4' || family === '4';
        if (isV4 && !addr.internal) {
          return addr.address;
        }
      }
    }
    return null;
  }
  /**
   * Reads GET /bridge (name, firmware, WiFi, cloud connection) and updates the bridge device.
   * Runs at start, every hour and after the bridge has restarted (e.g. firmware update).
   *
   */
  private async updateBridgeInfo(): Promise<void> {
    this.lastBridgeInfo = Date.now();
    await this.requestClient({
      method: 'get',
      url: `http://${this.config.bridgeip}/${this.apiVersion}/bridge`,
      headers: {
        accept: '*/*',
        api_token: this.hashedAPIKey(),
      },
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        await this.ensureDevice('bridge', res.data.name || 'Bridge', {}, true);
        await this.writeFields('bridge', res.data, BRIDGE_FIELDS);
      })
      .catch((error: AxiosError) => this.logRequestError(error, 'Bridge info'));
  }

  /**
   * Reads the bridge info again a few seconds after the bridge reported a new cloud connection,
   * which happens after every restart (firmware update). Several events within that time read once.
   */
  private scheduleBridgeInfo(): void {
    if (this.isUnloading) {
      return;
    }
    this.bridgeInfoTimeout && this.clearTimeout(this.bridgeInfoTimeout);
    this.bridgeInfoTimeout = this.setTimeout(() => {
      this.bridgeInfoTimeout = null;
      void this.updateBridgeInfo();
    }, 10 * 1000);
  }

  /**
   * Reads the bridge and all locks and creates/updates their objects.
   *
   */
  private async getDeviceList(): Promise<void> {
    this.log.info(`Getting devices from bridge ${this.config.bridgeip}`);
    await this.updateBridgeInfo();
    if (this.bridgeReachable === false) {
      // the lock list would fail the same way, getDeviceList() runs again when the bridge is back
      return;
    }
    await this.requestClient({
      method: 'get',
      url: `http://${this.config.bridgeip}/${this.apiVersion}/lock`,
      headers: {
        accept: '*/*',
        api_token: this.hashedAPIKey(),
      },
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        this.log.info(`Found ${res.data.length} devices`);

        for (const device of res.data as BridgeDevice[]) {
          const id = device.id.toString().replace(this.FORBIDDEN_CHARS, '_');
          await this.setupDevice(id, device);
          await this.writeDevice(id, device);
        }
      })
      .catch((error: AxiosError) => this.logRequestError(error, 'Lock list'));
  }

  /**
   * Creates the objects of a device once per run: at start, or with the first successful poll
   * for a lock that was added later or could not be read at start.
   *
   * @param id device id
   * @param device device of GET /lock
   */
  private async setupDevice(id: string, device: BridgeDevice): Promise<void> {
    if (this.setupDone.has(id)) {
      return;
    }
    this.setupDone.add(id);
    try {
      await this.ensureDevice(
        id,
        device.name || `${DEVICE_TYPES[device.type ?? -1] || 'Device'} ${id}`,
        { type: device.type },
        true,
      );
      if (device.type !== 2 && device.type !== 4) {
        return;
      }
      await this.createRemoteObjects(id);
      await this.createLastActionObjects(id);
    } catch (error) {
      // try again with the next poll
      this.setupDone.delete(id);
      throw error;
    }
    if (this.config.pinManagement) {
      // at start the PIN manager loads the complete list incl. aliases after the webhooks are registered
      this.pinManager.addLock(id);
      if (this.pinManagerStarted) {
        this.pinManager
          .load(id, true)
          .catch((e: Error) => this.log[isUnreachable(e) ? 'debug' : 'warn'](`PIN management ${id}: ${e.message}`));
      }
    } else if (this.config.loadPinAliases !== false) {
      this.loadPinAliases(id).catch((e: unknown) => this.log.debug(`PIN list: ${String(e)}`));
    }
  }

  /**
   * Removes objects of older adapter versions and converts locks/keypads from channel to device.
   *
   */
  private async migrateObjects(): Promise<void> {
    const prefix = `${this.namespace}.`;
    let objects: Record<string, ioBroker.Object>;
    try {
      objects = await this.getAdapterObjectsAsync();
    } catch (error) {
      this.log.warn(`Cannot read objects for migration: ${(error as Error).message}`);
      return;
    }
    for (const [fullId, obj] of Object.entries(objects)) {
      const id = fullId.substring(prefix.length);
      const parts = id.split('.');
      if (parts.length === 1 && obj.type === 'channel' && id !== 'info') {
        // up to 0.4.x json2iob turned the lock/bridge objects into channels without name.
        // Keypads only exist from webhooks, their name comes from the old deviceType state.
        const typeState = await this.getStateAsync(`${id}.deviceType`).catch(() => null);
        const type = typeState ? Number(typeState.val) : NaN;
        const name = obj.common && obj.common.name ? obj.common.name : `${DEVICE_TYPES[type] || 'Device'} ${id}`;
        await this.extendObjectAsync(id, { type: 'device', common: { name } });
      }
      // apply roles, names and units to states of 0.4.x right away (keypads may not send data for days)
      if (parts.length === 2 && obj.type === 'state') {
        const def = (parts[0] === 'bridge' ? BRIDGE_FIELDS : DEVICE_FIELDS)[parts[1]];
        if (def) {
          await this.extendObjectAsync(id, { common: this.fieldCommon(def) });
        }
      }
      const sub = parts.slice(1).join('.');
      if (parts.length > 1 && OBSOLETE_STATES.includes(sub)) {
        await this.delObjectAsync(id);
        if (sub === 'remote.lock') {
          this.log.warn(
            `${id} was removed. Use ${parts[0]}.remote.open instead: true = unlock, false = lock (ioBroker role switch.lock)`,
          );
        }
      }
    }
  }

  /**
   * Creates or updates a device object.
   *
   * @param id device id
   * @param name name of the device
   * @param native native part
   * @param rename true: set the name even if the object exists (name from the bridge)
   */
  private async ensureDevice(
    id: string,
    name: ioBroker.StringOrTranslated,
    native: Record<string, unknown>,
    rename?: boolean,
  ): Promise<void> {
    if (this.knownObjects.has(id) && !rename) {
      return;
    }
    if (!rename) {
      const existing = await this.getObjectAsync(id);
      // keep a name the user gave the device, only fill in missing names (objects of 0.4.x had none)
      if (existing && existing.type === 'device' && existing.common && existing.common.name) {
        this.knownObjects.add(id);
        return;
      }
    }
    await this.extendObjectAsync(id, { type: 'device', common: { name }, native });
    this.knownObjects.add(id);
  }

  /**
   * Creates an object once per adapter run (extendObject keeps user changes like custom settings).
   *
   * @param id object id
   * @param obj object definition
   */
  private async ensureObject(id: string, obj: ioBroker.PartialObject): Promise<void> {
    if (this.knownObjects.has(id)) {
      return;
    }
    await this.extendObjectAsync(id, obj);
    this.knownObjects.add(id);
  }

  /**
   * Writes API data as states. Objects follow lib/objects.ts, unknown fields of newer
   * firmware get a generic object. Values are only written when they changed.
   *
   * @param base object id of the device or channel
   * @param data API data
   * @param fields definitions for this level
   */
  private async writeFields(
    base: string,
    data: Record<string, unknown>,
    fields: Record<string, FieldDef>,
  ): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      if (value == null || IGNORED_KEYS.has(key)) {
        continue;
      }
      if (key === 'deviceSettings' && typeof value === 'object') {
        await this.ensureObject(`${base}.deviceSettings`, {
          type: 'channel',
          common: { name: 'Device settings (change them in the Tedee app)' },
          native: {},
        });
        await this.writeFields(`${base}.deviceSettings`, value as Record<string, unknown>, SETTINGS_FIELDS);
        continue;
      }
      const def = fields[key] || genericField(key, value);
      if (!def) {
        continue;
      }
      const id = `${base}.${key.replace(this.FORBIDDEN_CHARS, '_')}`;
      await this.ensureObject(id, { type: 'state', common: this.fieldCommon(def), native: {} });
      const val = def.convert ? def.convert(value) : (value as ioBroker.StateValue);
      await this.setStateChangedAsync(id, val, true);
    }
  }

  /**
   * Builds common of a read-only state from a field definition.
   *
   * @param def field definition
   * @returns common
   */
  private fieldCommon(def: FieldDef): ioBroker.StateCommon {
    const common: ioBroker.StateCommon = { name: def.name, type: def.type, role: def.role, read: true, write: false };
    if (def.unit) {
      common.unit = def.unit;
    }
    if (def.states) {
      common.states = def.states;
    }
    return common;
  }

  /**
   * Writes the data of a lock or keypad and keeps remote.open in sync with the lock state.
   *
   * @param id device id
   * @param data data of GET /lock or a webhook
   */
  private async writeDevice(id: string, data: Record<string, unknown>): Promise<void> {
    await this.writeFields(id, data, DEVICE_FIELDS);
    if (typeof data.state !== 'number') {
      return;
    }
    const open = OPEN_STATES.includes(data.state);
    if (open || data.state === LOCKED_STATE) {
      this.lastOpen[id] = open;
      this.pendingOpen.delete(id);
      if (this.knownObjects.has(`${id}.remote.open`)) {
        await this.setStateChangedAsync(`${id}.remote.open`, open, true);
      }
    }
  }

  /**
   * Sets remote.open back to the last position the lock reported. Otherwise the commanded value would
   * stay after a failed command and the door would look locked although it is not.
   *
   * @param id device id
   */
  private async restoreOpen(id: string): Promise<void> {
    this.pendingOpen.delete(id);
    // null: the lock has not reported a position in this run
    await this.setStateAsync(`${id}.remote.open`, this.lastOpen[id] ?? null, true);
  }

  /**
   * Creates the command states of a lock.
   *
   * @param id device id
   */
  private async createRemoteObjects(id: string): Promise<void> {
    await this.ensureObject(`${id}.remote`, { type: 'channel', common: { name: 'Commands' }, native: {} });
    const remotes: Record<string, ioBroker.StateCommon> = {
      // ioBroker role switch.lock means true = open/unlocked, false = locked.
      // Together with button.open.door this is the "lock" template of the type-detector (Alexa, HomeKit, Material).
      open: {
        name: 'Unlock (true) / lock (false)',
        type: 'boolean',
        role: 'switch.lock',
        read: true,
        write: true,
      },
      unlock: {
        name: 'Unlock with mode',
        type: 'number',
        role: 'level',
        read: true,
        write: true,
        def: 0,
        states: { 0: 'Normal', 2: 'Force', 3: 'Without auto pull spring', 4: 'Unlock or pull spring' },
      },
      pull: {
        name: 'Pull the latch (open the door)',
        type: 'boolean',
        role: 'button.open.door',
        read: false,
        write: true,
      },
      refresh: { name: 'Read the lock data now', type: 'boolean', role: 'button', read: false, write: true },
    };
    for (const [command, common] of Object.entries(remotes)) {
      await this.ensureObject(`${id}.remote.${command}`, { type: 'state', common, native: {} });
    }
  }

  /**
   * Starts the local webhook server and registers it at the bridge.
   *
   */
  private async startWebhooks(): Promise<void> {
    const port = await this.getPortAsync(29170);
    const host = this.getCallbackHost();
    if (!host) {
      this.log.error(
        'No callback address found, cannot start webhooks. Please set "Callback host" in the instance settings',
      );
      return;
    }
    this.callbackHost = host;
    // plain node:http instead of express/body-parser. The bridge only POSTs small
    // JSON bodies to one path, a framework adds ~60 packages and regular security updates for nothing.
    this.webhookServer = http.createServer((req, res) => this.onWebhookRequest(req, res));
    this.webhookServer.on('error', (error) => this.log.error(`Webhook server: ${error.message}`));
    // no listen host -> Node binds to "::" (dual stack), so IPv4 and IPv6 callbacks both arrive.
    this.webhookServer.listen(port, () => {
      this.log.info(`Webhooks listening on port ${port} (IPv4 + IPv6)`);
    });
    this.webhookPort = port;
    await this.registerWebhook();
  }

  /**
   * Registers the webhook, a second call waits for the running registration.
   */
  private registerWebhook(): Promise<void> {
    this.registering ??= this.doRegisterWebhook().finally(() => {
      this.registering = null;
    });
    return this.registering;
  }

  /**
   * Removes old registrations of this adapter and registers the webhook at the bridge.
   *
   */
  private async doRegisterWebhook(): Promise<void> {
    this.webhookRegistered = false;
    const host = this.callbackHost;
    const port = this.webhookPort;
    //receive list of webhooks
    await this.cleanWebhooks();
    if (this.bridgeReachable === false) {
      // registerWebhook() runs again when the bridge is back
      return;
    }
    await this.sleep(1500);
    if (this.isUnloading) {
      return;
    }
    //register webhook
    this.log.info(`Registering webhook ` + `http://${host}:${port}/webhook`);
    await this.requestClient({
      method: 'post',
      url: `http://${this.config.bridgeip}/${this.apiVersion}/callback`,
      // webhook (un)registration also runs on stop, it must not wait behind a long PIN list
      priority: true,
      headers: {
        accept: '*/*',
        api_token: this.hashedAPIKey(),
        'Content-Type': 'application/json',
      },
      data: {
        url: `http://${host}:${port}/webhook`,
        headers: [],
      },
    })
      .then((res) => {
        this.log.debug(JSON.stringify(res.data));
        this.webhookRegistered = true;
        this.webhookErrorLogged = false;
        this.log.info('Webhook registered');
      })
      .catch((error: AxiosError) => {
        if (isUnreachable(error)) {
          // already reported, registered again when the bridge is back
          return;
        }
        if (this.webhookErrorLogged) {
          this.log.debug(`Webhook registration: ${error.message}`);
          return;
        }
        this.webhookErrorLogged = true;
        this.log.error("Couldn't register webhook. The adapter tries again after the next successful update.");
        this.logRequestError(error, 'Webhook registration');
      });
  }

  /**
   * Handles a request of the bridge on the webhook server.
   * Only `POST /webhook` with a JSON body (max. 64 kB) is accepted.
   *
   * @param req incoming request
   * @param res response
   */
  private onWebhookRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'POST' || (req.url || '').split('?')[0] !== '/webhook') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (error) => this.log.debug(`Webhook request: ${error.message}`));
    req.on('end', () => {
      if (res.writableEnded) {
        return;
      }
      // answer first. The bridge handles one request at a time and waits for
      // this response, so a PIN list request inside the handler would block both sides.
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
      const raw = Buffer.concat(chunks).toString('utf8');
      this.log.debug(raw);
      let body: WebhookBody;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch (error) {
        this.log.warn(`Invalid webhook payload: ${String(error)}`);
        return;
      }
      this.handleWebhook(body).catch((error: Error) => this.log.warn(`Webhook: ${error.message}`));
    });
  }

  /**
   * Processes a webhook event of the bridge.
   *
   * @param body parsed webhook body
   */
  private async handleWebhook(body: WebhookBody): Promise<void> {
    if (this.firstWebhook == null) {
      this.firstWebhook = Date.now();
      this.log.info('Webhook connected successfully');
    }
    if (!body || !body.data) {
      return;
    }
    const data = body.data;
    const rawId = data.deviceId;
    if (rawId && (typeof rawId === 'number' || typeof rawId === 'string')) {
      const deviceId = String(rawId).replace(this.FORBIDDEN_CHARS, '_');
      // keypads are not part of GET /lock, they appear with their first webhook (e.g. battery level)
      const type = Number(data.deviceType);
      await this.ensureDevice(deviceId, `${DEVICE_TYPES[type] || 'Device'} ${deviceId}`, { type });
      await this.writeDevice(deviceId, data);
      if (body.event === 'lock-status-changed') {
        await this.handleLastAction(deviceId, data).catch((e: unknown) => this.log.warn(`lastAction: ${String(e)}`));
      }
    } else {
      await this.writeFields('bridge', data, BRIDGE_FIELDS);
      if (body.event === 'backend-connection-changed') {
        // sent after every restart of the bridge, e.g. after a firmware update
        this.scheduleBridgeInfo();
      }
    }
  }

  /**
   * Checks whether a registered bridge callback belongs to this adapter.
   * Matches callbacks pointing to "/webhook" on our callback host (any port, so
   * stale registrations from a previous port are removed as well).
   *
   * @param url callback URL as returned by GET /callback
   * @returns true if the callback was registered by this adapter
   */
  private isOwnWebhook(url: string): boolean {
    if (!url || !this.callbackHost) {
      return false;
    }
    try {
      const parsed = new URL(url);
      return parsed.hostname === this.callbackHost && parsed.pathname === '/webhook';
    } catch {
      return false;
    }
  }

  /**
   * Removes webhooks registered by this adapter from the bridge.
   *
   * Note: previously every callback on the bridge was deleted, which also
   * removed webhooks of other integrations (e.g. Home Assistant) on each adapter start/stop.
   *
   */
  private async cleanWebhooks(): Promise<void> {
    if (!this.config.bridgeip || !this.config.token) {
      return;
    }

    await this.requestClient({
      method: 'get',
      url: `http://${this.config.bridgeip}/${this.apiVersion}/callback`,
      // webhook (un)registration also runs on stop, it must not wait behind a long PIN list
      priority: true,
      headers: {
        accept: '*/*',
        api_token: this.hashedAPIKey(),
      },
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        const webhooks: BridgeCallback[] = Array.isArray(res.data) ? res.data : [];
        for (const webhook of webhooks) {
          if (!this.isOwnWebhook(webhook.url)) {
            this.log.debug(`Keeping foreign webhook ${webhook.id} ${webhook.url}`);
            continue;
          }
          this.log.info(`Deleting webhook ${webhook.id} ${webhook.url}`);
          await this.sleep(500);
          await this.requestClient({
            method: 'delete',
            url: `http://${this.config.bridgeip}/${this.apiVersion}/callback/${webhook.id}`,
            priority: true,
            headers: {
              accept: '*/*',
              api_token: this.hashedAPIKey(),
            },
          })
            .then((res) => {
              this.log.debug(JSON.stringify(res.data));
              this.log.info('Webhook deleted');
            })
            .catch((error: AxiosError) => this.logRequestError(error, 'Delete webhook'));
        }
      })
      .catch((error: AxiosError) => this.logRequestError(error, 'Webhook list'));
  }
  /**
   * Creates the lastAction channel of a lock.
   *
   * @param id device id
   */
  private async createLastActionObjects(id: string): Promise<void> {
    await this.extendObjectAsync(`${id}.lastAction`, {
      type: 'channel',
      common: { name: 'Last action (who / how the lock was operated)' },
      native: {},
    });
    const lastActionStates: {
      id: string;
      name: string;
      type: ioBroker.CommonType;
      role: string;
      states?: Record<number, string>;
    }[] = [
      { id: 'action', name: 'Action', type: 'string', role: 'text' },
      { id: 'source', name: 'Source (how)', type: 'number', role: 'value', states: this.actionSources },
      { id: 'sourceName', name: 'Source name', type: 'string', role: 'text' },
      { id: 'userId', name: 'User / PIN / fingerprint id', type: 'number', role: 'value' },
      { id: 'pinAlias', name: 'PIN alias (keypad only)', type: 'string', role: 'text' },
    ];
    for (const state of lastActionStates) {
      await this.extendObjectAsync(`${id}.lastAction.${state.id}`, {
        type: 'state',
        common: {
          name: state.name,
          type: state.type,
          role: state.role,
          read: true,
          write: false,
          states: state.states,
        },
        native: {},
      });
    }
  }

  /**
   * Updates lastAction.* from a lock-status-changed webhook.
   * Only the first event of an operation is used (4 = opening, 5 = closing, 8 = pulling
   * without a preceding unlock), so the following pull events do not overwrite the source.
   * Turning the knob by hand (source 0) has no motor states 4/5/8, the lock reports the
   * end state directly: 6 = locked, 2 = unlocked, 7 = pulled.
   *
   * @param id device id
   * @param data webhook data
   */
  private async handleLastAction(id: string, data: Record<string, unknown>): Promise<void> {
    if (!data || data.state == null || data.source == null) {
      return;
    }
    const now = Date.now();
    const recent = now - (this.lastActionTime[id] || 0) < 15 * 1000;
    const previous = this.lastLockState[id];
    const state = Number(data.state);
    this.lastLockState[id] = state;
    let action: string | null = null;
    if (state === 4) {
      action = 'unlock';
    } else if (state === 5) {
      action = 'lock';
    } else if (state === 8 && !recent) {
      action = 'pull';
    } else if (Number(data.source) === 0 && state !== previous) {
      // manual operation, determined on a Lock PRO (FW 2.4.48154). 2 after a pull (7)
      // is the spring returning, not an unlock; 3 (partially open) is only an intermediate state.
      if (state === 6) {
        action = 'lock';
      } else if (state === 2 && previous !== 7 && previous !== 8) {
        action = 'unlock';
      } else if (state === 7) {
        action = 'pull';
      }
    }
    if (!action) {
      return;
    }
    this.lastActionTime[id] = now;
    const source = Number(data.source);
    // user_id -1: keypad lock button without PIN, 0: operated at the lock itself
    const userId = data.user_id == null || Number(data.user_id) < 0 ? null : Number(data.user_id);
    let pinAlias = '';
    // undefined for instances created before this option existed -> enabled
    if (userId != null && this.pinSources.includes(source) && this.config.loadPinAliases !== false) {
      pinAlias = await this.getPinAlias(id, userId);
    }
    await this.setStateAsync(`${id}.lastAction.source`, source, true);
    await this.setStateAsync(`${id}.lastAction.sourceName`, this.actionSources[source] || `Unknown (${source})`, true);
    await this.setStateAsync(`${id}.lastAction.userId`, userId, true);
    await this.setStateAsync(`${id}.lastAction.pinAlias`, pinAlias, true);
    // written last, so scripts can trigger on lastAction.action and read the other states
    await this.setStateAsync(`${id}.lastAction.action`, action, true);
  }

  /**
   * Returns the alias of a PIN, reloads the PIN list once if the id is unknown.
   *
   * @param id device id
   * @param pinId PIN id (user_id of the webhook)
   * @returns alias of the PIN or empty string if unknown
   */
  private async getPinAlias(id: string, pinId: number): Promise<string> {
    let cache = this.pinCache[id];
    if (!cache || cache.aliases[pinId] == null) {
      await this.loadPinAliases(id).catch((e: unknown) => this.log.debug(`PIN list: ${String(e)}`));
      cache = this.pinCache[id];
    }
    return (cache && cache.aliases[pinId]) || '';
  }

  /**
   * Loads id/alias of all PINs of a lock (GET /lock/{id}/pin, Bridge API >= 1.19).
   * Uses listVersion, so an unchanged list is answered with 304 without body.
   *
   * Note: the bridge reads the list via BLE (~5 PINs per second) and is blocked
   * meanwhile. Therefore only loaded on start and when an unknown PIN id shows up.
   *
   * @param id device id
   */
  private async loadPinAliases(id: string): Promise<void> {
    if (!this.pinCache[id]) {
      this.pinCache[id] = { listVersion: 0, aliases: {}, supported: true, loading: null };
    }
    const cache = this.pinCache[id];
    if (!cache.supported) {
      return;
    }
    if (cache.loading) {
      await cache.loading;
      return;
    }
    cache.loading = this.requestClient({
      method: 'get',
      url: `http://${this.config.bridgeip}/${this.apiVersion}/lock/${id}/pin`,
      params: cache.listVersion ? { listVersion: cache.listVersion } : undefined,
      headers: { accept: '*/*', api_token: this.hashedAPIKey() },
      timeout: 2 * 60 * 1000,
      validateStatus: (status) => (status >= 200 && status < 300) || status === 304,
    })
      .then((res) => {
        if (res.status === 304) {
          return;
        }
        const pins: { id?: number; alias?: string }[] = res.data && Array.isArray(res.data.pins) ? res.data.pins : [];
        const aliases: Record<number, string> = {};
        for (const pin of pins) {
          if (pin && pin.id != null) {
            aliases[pin.id] = pin.alias || '';
          }
        }
        cache.aliases = aliases;
        cache.listVersion = Number(res.data.listVersion) || 0;
        this.log.info(`Loaded ${pins.length} PIN aliases for lock ${id}`);
      })
      .catch((error: AxiosError) => {
        const status = error.response?.status;
        if (status === 400 || status === 404) {
          // bridge firmware without PIN API (< v1.19)
          cache.supported = false;
          this.log.info('Bridge does not support the PIN API, lastAction.pinAlias stays empty');
          return;
        }
        this.log.debug(`Could not load PIN list: ${String(error)}`);
      })
      .finally(() => {
        cache.loading = null;
      });
    await cache.loading;
  }

  /**
   * Tracks whether the bridge answers and reports changes once instead of on every request.
   *
   * @param reachable true: the bridge answered a request
   * @param error network error if not reachable
   * @param error.code error code, e.g. ECONNREFUSED
   */
  private setBridgeReachable(reachable: boolean, error?: { code?: string }): void {
    const before = this.bridgeReachable;
    this.bridgeReachable = reachable;
    this.setStateChanged('info.connection', reachable, true);
    if (reachable) {
      if (before === false && !this.isUnloading) {
        this.log.info(`Bridge ${this.config.bridgeip} is reachable again`);
        this.onBridgeBack();
      }
      return;
    }
    if (before !== false && !this.isUnloading) {
      // one clear message instead of a warning per retry. Typical cause in the
      // forum: the router gave the bridge a new IP address, the adapter still uses the old one.
      this.log.error(
        `Bridge not reachable at ${this.config.bridgeip} (${(error && error.code) || 'no answer'}). ` +
          'Please check the IP address in the instance settings (best: give the bridge a fixed IP address in your router), ' +
          'that the bridge is powered and in the WiFi, and that the local API is enabled in the Tedee app. ' +
          'The adapter keeps trying.',
      );
    }
  }

  /**
   * Catches up on what failed while the bridge was unreachable: device list, webhook, PINs.
   */
  private onBridgeBack(): void {
    if (this.recovering) {
      return;
    }
    this.recovering = (async () => {
      if (this.setupDone.size === 0) {
        await this.getDeviceList();
      }
      if (this.webhookServer) {
        // the bridge may have been restarted or reset, registering again is cheap and removes the old entry
        await this.registerWebhook();
      }
      if (this.config.pinManagement) {
        for (const lockId of Object.keys(this.pinManager.locks)) {
          await this.pinManager
            .load(lockId, false)
            .catch((e: AxiosError) => this.logRequestError(e, `PIN list ${lockId}`, 'warn'));
        }
      }
    })()
      .catch((e: Error) => this.log.warn(`Bridge reconnect: ${e.message}`))
      .finally(() => {
        this.recovering = null;
      });
  }

  /**
   * Logs a failed request. "Bridge not reachable" is reported once by setBridgeReachable().
   *
   * @param error axios error
   * @param context what was requested
   * @param level log level
   */
  private logRequestError(error: AxiosError | undefined, context: string, level: 'error' | 'warn' = 'error'): void {
    if (isUnreachable(error)) {
      this.log.debug(`${context}: ${error?.code}`);
      return;
    }
    this.log[level](`${context}: ${error?.message || String(error)}`);
    if (error?.response) {
      this.log[level](JSON.stringify(error.response.data));
    }
  }

  /**
   * Waits without the adapter timer: must also work while the adapter is unloading.
   *
   * @param ms milliseconds
   */
  private async sleep(ms: number): Promise<void> {
    await wait(ms);
  }

  /**
   * Builds the api_token header: SHA256(token + timestamp) + timestamp.
   *
   * @returns token for one request
   */
  readonly hashedAPIKey = (): string => {
    //api_key = SHA256(token + timestamp) + timestamp
    const timestamp = Date.now();
    const hash = crypto
      .createHash('sha256')
      .update(this.config.token + timestamp)
      .digest('hex');
    return hash + timestamp;
  };

  /**
   * Backup poll of all locks (the webhooks deliver changes right away).
   */
  private async updateDevices(): Promise<void> {
    if (Date.now() - (this.lastBridgeInfo || 0) > 60 * 60 * 1000) {
      await this.updateBridgeInfo();
    }
    await this.requestClient({
      method: 'get',
      url: `http://${this.config.bridgeip}/${this.apiVersion}/lock`,
      headers: {
        'Content-Type': 'application/json',
        api_token: this.hashedAPIKey(),
      },
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        for (const device of res.data as BridgeDevice[]) {
          const id = device.id.toString().replace(this.FORBIDDEN_CHARS, '_');
          await this.setupDevice(id, device);
          await this.writeDevice(id, device);
          if (this.pendingOpen.has(id) && !MOVING_STATES.includes(Number(device.state))) {
            // neither open nor locked, e.g. unknown or uncalibrated: the command did not bring a result
            await this.restoreOpen(id);
          }
        }
        this.tokenErrors = 0;
        if (this.webhookServer && !this.webhookRegistered && !this.recovering && !this.isUnloading) {
          // the bridge rejected the registration, e.g. 401 or 503 right after its restart
          await this.registerWebhook();
        }
        if (this.config.pinManagement) {
          await this.pinManager.updateActive();
        }
      })
      .catch((error: AxiosError) => {
        //check for socket hangup
        if (error.code === 'ECONNRESET') {
          this.log.info('Bridge is busy. Cannot handle more requests');
          return;
        }
        if (error.response && error.response.status === 401) {
          // the token contains a timestamp. Right after a restart the clock of the
          // bridge is not set yet and it rejects one or two polls. Only a lasting 401 means a wrong token.
          this.tokenErrors = (this.tokenErrors || 0) + 1;
          if (this.tokenErrors < 3) {
            this.log.debug(`Update: token rejected (${this.tokenErrors}), bridge probably restarting`);
          } else if (this.tokenErrors === 3) {
            this.log.error(
              'The bridge rejects the API token. Please check the token in the instance settings ' +
                '(Tedee app: bridge -> Settings -> API) and that the time of the bridge is correct.',
            );
          }
          return;
        }
        this.logRequestError(error, 'Update', 'warn');
      });
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback callback of js-controller, must be called in any case
   */
  private async onUnload(callback: () => void): Promise<void> {
    try {
      this.isUnloading = true;
      this.refreshTimeout && this.clearTimeout(this.refreshTimeout);
      this.updateTimeout && this.clearTimeout(this.updateTimeout);
      this.bridgeInfoTimeout && this.clearTimeout(this.bridgeInfoTimeout);
      //wait to prevent busy bridge
      await this.sleep(500);
      await this.cleanWebhooks();
      if (this.webhookServer) {
        this.webhookServer.close();
        // open keep-alive connections of the bridge would keep the process alive until it is killed
        this.webhookServer.closeAllConnections();
      }
      await this.setState('info.connection', false, true);
      callback();
    } catch {
      callback();
    }
  }

  /**
   * Is called if a subscribed state changes
   *
   * @param id id of the changed state
   * @param state new state, null if deleted
   */
  private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
    if (!state || state.ack) {
      return;
    }
    const parts = id.split('.');
    const deviceId = parts[2];
    if (parts[3] === 'pins') {
      if (this.config.pinManagement) {
        await this.pinManager.handleStateChange(deviceId, parts.slice(4));
      }
      // a deleted PIN has no state any more
      if (await this.getObjectAsync(id)) {
        await this.setStateAsync(id, state.val, true);
      }
      return;
    }
    if (parts[3] !== 'remote') {
      return;
    }
    let command: 'lock' | 'unlock' | 'pull';
    let mode = 0;
    switch (parts[4]) {
      case 'refresh':
        if (state.val) {
          await this.updateDevices();
        }
        await this.setStateAsync(id, state.val, true);
        return;
      case 'open':
        // switch.lock: true = unlock, false = lock
        command = state.val ? 'unlock' : 'lock';
        break;
      case 'unlock':
        command = 'unlock';
        mode = typeof state.val === 'number' ? state.val : Number(state.val) || 0;
        break;
      case 'pull':
        if (!state.val) {
          await this.setStateAsync(id, state.val, true);
          return;
        }
        command = 'pull';
        break;
      default:
        return;
    }
    const headers: Record<string, string> = {
      accept: '*/*',
      api_token: this.hashedAPIKey(),
    };
    // The "mode" header is only defined for /unlock (0, 2, 3, 4). Other values are rejected with 403.
    if (command === 'unlock') {
      if (![0, 2, 3, 4].includes(mode)) {
        this.log.warn(`Invalid unlock mode ${mode}. Allowed: 0, 2, 3, 4`);
        await this.setStateAsync(id, 0, true);
        return;
      }
      if (mode !== 0) {
        headers.mode = mode.toString();
      }
    }
    const url = `http://${this.config.bridgeip}/${this.apiVersion}/lock/${deviceId}/${command}`;
    this.log.debug(`Sending url: ${url}`);
    const sent = await this.requestClient({
      method: 'POST',
      url: url,
      headers: headers,
      priority: true,
      // a lock command is repeated after 503 and, for lock/unlock, after a reset
      // connection (ECONNRESET): Bridge API 1.20 says the busy bridge "answers a new one with 503 …
      // or resets a waiting connection. Retry after a short delay in both cases." Lock and unlock
      // twice leave the same state; pull is not repeated after a reset, a second pull would open the
      // door again. Other errors (405, 406, timeout) do not prove that the motor did not move.
      retryPolicy: {
        retries: 3,
        retryCondition: (error: AxiosError) =>
          (!!error.response && error.response.status === 503) ||
          (command !== 'pull' && !error.response && error.code === 'ECONNRESET'),
        retryDelay: () => 1000,
      },
    })
      .then((res) => {
        // the bridge answers lock commands with 204 and an empty body,
        // logging res.data at info level only produced a line with "".
        this.log.info(`Command ${command} sent to lock ${deviceId}`);
        this.log.debug(`Bridge response ${res.status}: ${JSON.stringify(res.data)}`);
        return true;
      })
      .catch((error: AxiosError) => {
        if (isUnreachable(error)) {
          // the user waits for the door, so every lost command is reported
          this.log.warn(`Command ${command} for lock ${deviceId} not sent: bridge not reachable`);
          return false;
        }
        if (!error.response && error.code === 'ECONNRESET') {
          this.log.warn(
            `Command ${command} for lock ${deviceId} failed: connection reset by the busy bridge, please try again`,
          );
          return false;
        }
        if (error.response && error.response.status === 406) {
          // the lock refused the command (e.g. already locked, busy, not calibrated), not an adapter error
          const reason = describeBleError(error.response.data);
          this.log.warn(`Command ${command} for lock ${deviceId} refused by the lock${reason ? `: ${reason}` : ''}`);
          this.log.debug(`Bridge response 406: ${JSON.stringify(error.response.data)}`);
          return false;
        }
        this.logRequestError(error, `Command ${command} for lock ${deviceId}`);
        return false;
      });
    // every command is confirmed, also a failed one
    if (parts[4] !== 'open') {
      await this.setStateAsync(id, parts[4] === 'unlock' ? mode : state.val, true);
    } else if (sent) {
      // confirmed by writeDevice() with the position the lock reports
      this.pendingOpen.add(deviceId);
    } else {
      await this.restoreOpen(deviceId);
    }
    // the result arrives by webhook, the poll is only a backup if a webhook got lost
    this.refreshTimeout && this.clearTimeout(this.refreshTimeout);
    this.refreshTimeout = this.setTimeout(() => {
      void this.updateDevices();
    }, 10 * 1000);
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Tedee(options);
} else {
  // otherwise start the instance directly
  (() => new Tedee())();
}
