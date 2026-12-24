"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var utils = __toESM(require("@iobroker/adapter-core"));
var import_axios = __toESM(require("axios"));
var crypto = __toESM(require("node:crypto"));
var http = __toESM(require("node:http"));
var os = __toESM(require("node:os"));
var import_promises = require("node:timers/promises");
var import_bleError = require("./lib/bleError");
var import_bridgeStatus = require("./lib/bridgeStatus");
var import_help = require("./lib/help");
var import_objects = require("./lib/objects");
var import_pinManager = require("./lib/pinManager");
var import_requestQueue = require("./lib/requestQueue");
var import_retry = require("./lib/retry");
const OPEN_STATES = [2, 3, 7, 8, 255];
const LOCKED_STATE = 6;
const MOVING_STATES = [4, 5];
class Tedee extends utils.Adapter {
  /** devices of GET /lock whose objects were set up in this run */
  setupDone = /* @__PURE__ */ new Set();
  userAgent;
  apiVersion = "v1.0";
  /** objects created/updated in this adapter run */
  knownObjects = /* @__PURE__ */ new Set();
  httpClient;
  requestQueue = new import_requestQueue.RequestQueue();
  /** null = not known yet */
  bridgeReachable = null;
  /** running recovery after the bridge was unreachable */
  recovering = null;
  updateTimeout = null;
  refreshTimeout = null;
  bridgeInfoTimeout = null;
  /** time of the last GET /bridge */
  lastBridgeInfo = 0;
  /** polls in a row rejected with 401 */
  tokenErrors = 0;
  isUnloading = false;
  pinManager;
  callbackHost;
  webhookPort;
  webhookServer;
  /** true: the bridge accepted the webhook, false: it is registered again after the next poll */
  webhookRegistered = false;
  /** running registration */
  registering = null;
  /** the failed registration was reported, repetitions only log at debug level */
  webhookErrorLogged = false;
  /** the PIN lists of the locks known at start are loaded by the PIN manager itself */
  pinManagerStarted = false;
  /** time of the first webhook of this run */
  firstWebhook;
  /**
   * Webhook "source" values of lock-status-changed events.
   *
   * Note: not documented in the Bridge API. Values determined with a Lock PRO,
   * Keypad PRO and Bridge FW 2.2.48155. Unknown values are kept as raw number.
   */
  actionSources = {
    0: "Manual (turned by hand)",
    1: "Button",
    2: "App / cloud API",
    7: "Auto pull spring",
    10: "Keypad",
    18: "Local Bridge API (e.g. ioBroker)",
    20: "Auto pull spring (local Bridge API)",
    22: "Keypad (pull spring)",
    23: "Fingerprint",
    24: "Fingerprint (pull spring)"
  };
  /** sources whose user_id is the PIN id on the lock */
  pinSources = [10, 22];
  /** PIN alias cache per lock */
  pinCache = {};
  /** time of the last lastAction update per lock */
  lastActionTime = {};
  /** last lock state reported by a webhook, per lock */
  lastLockState = {};
  /** last position reported by the bridge per lock: true = open, false = locked */
  lastOpen = {};
  /** locks that accepted a remote.open command and have not reported the new position yet */
  pendingOpen = /* @__PURE__ */ new Set();
  /**
   * @param options adapter options
   */
  constructor(options = {}) {
    super({
      ...options,
      name: "tedee"
    });
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
    this.on("message", this.onMessage.bind(this));
    this.userAgent = `ioBroker v${this.version}`;
    this.httpClient = import_axios.default.create({
      withCredentials: true,
      headers: { "user-agent": this.userAgent },
      timeout: 3 * 60 * 1e3,
      //3min client timeout
      // Node >= 19 keeps HTTP connections alive by default. The bridge closes idle
      // connections, so the next request on a reused socket failed with ECONNRESET. Lock and PIN
      // commands are not retried, they failed completely. One connection per request avoids this.
      httpAgent: new http.Agent({ keepAlive: false })
    });
    this.pinManager = new import_pinManager.PinManager(this);
  }
  /**
   * Default retry rule: repeat on 405-599 and network errors, not after a timeout.
   * Lock commands (lock/unlock/pull) and PIN changes set their own rule per request
   * (retryPolicy), a 405/406 or a timeout after a command does not prove the motor did not move.
   */
  defaultRetry = {
    retries: 3,
    retryCondition: (error) => error.code !== "ECONNABORTED" && (!error.response || error.response.status >= 405 && error.response.status <= 599),
    // 503 = bridge busy, it asks for "Retry-After: 1"
    retryDelay: (attempt, error) => {
      var _a;
      return ((_a = error.response) == null ? void 0 : _a.status) === 503 ? 1e3 : (0, import_retry.exponentialDelay)(attempt, error);
    }
  };
  /**
   * Logs a repetition and calculates a new token for it (the token contains a timestamp).
   *
   * @param _attempt repetition, counts from 1
   * @param err error of the previous attempt
   * @param cfg request of the next attempt
   */
  onRetry(_attempt, err, cfg) {
    if (err.response && err.response.status === 503) {
      this.log.debug(`Bridge busy, retrying ${cfg.url} in 1 s`);
    } else if (err.response) {
      this.log.warn(`Retrying request to ${cfg.url} after ${err.response.status} ${err.response.statusText}`);
    } else if ((0, import_bridgeStatus.isUnreachable)(err) || err.code === "ECONNRESET") {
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
  requestClient = (config) => {
    const { priority, retryPolicy, ...request } = config;
    const policy = { ...this.defaultRetry, ...retryPolicy };
    return this.requestQueue.run(
      () => (0, import_retry.sendWithRetry)(
        (req) => this.httpClient(req),
        request,
        policy,
        (attempt, err, cfg) => this.onRetry(attempt, err, cfg)
      ),
      priority
    ).then(
      (res) => {
        this.setBridgeReachable(true);
        return res;
      },
      (error) => {
        if ((0, import_bridgeStatus.isUnreachable)(error)) {
          this.setBridgeReachable(false, error);
        }
        throw error;
      }
    );
  };
  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    await this.setState("info.connection", false, true);
    if (this.config.interval < 1) {
      this.log.info("Set interval to minimum 1");
      this.config.interval = 1;
    }
    if (this.config.interval > 2147483647) {
      this.log.info("Set interval to maximum 2147483647");
      this.config.interval = 2147483647;
    }
    if (!this.config.bridgeip || !this.config.token) {
      this.log.error("Please set Ip and bridge token in the instance settings");
      return;
    }
    this.subscribeStates("*.remote.*");
    this.subscribeStates("*.pins.*");
    await this.migrateObjects();
    await this.getDeviceList();
    await this.sleep(1500);
    await this.startWebhooks();
    this.scheduleUpdate();
    if (this.config.pinManagement) {
      this.pinManagerStarted = true;
      this.pinManager.start().catch((e) => this.log.warn(`PIN management: ${e.message}`));
    } else {
      await this.removePinObjects();
    }
  }
  /**
   * Removes the pins channels if PIN management is switched off.
   *
   */
  async removePinObjects() {
    const prefix = `${this.namespace}.`;
    const channels = await this.getObjectViewAsync("system", "channel", {
      startkey: prefix,
      endkey: `${prefix}\u9999`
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
  async onMessage(obj) {
    if (!obj || !obj.command) {
      return;
    }
    const reply = (result) => {
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, result, obj.callback);
      }
    };
    if (obj.command === "help") {
      reply({ help: import_help.HELP, commands: import_help.COMMANDS });
      return;
    }
    const commands = ["getPins", "getPin", "createPin", "updatePin", "deletePin", "refreshPins"];
    if (!commands.includes(obj.command)) {
      reply({ error: `unknown command ${obj.command}` });
      return;
    }
    if (!this.config.pinManagement) {
      reply({ error: "PIN management is disabled in the instance settings" });
      return;
    }
    try {
      reply(await this.pinManager.handleCommand(obj.command, obj.message));
    } catch (error) {
      const message = error instanceof import_pinManager.PinError ? error.message : `internal error: ${error.message}`;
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
  scheduleUpdate() {
    if (this.isUnloading) {
      return;
    }
    this.updateTimeout && this.clearTimeout(this.updateTimeout);
    this.updateTimeout = this.setTimeout(async () => {
      this.updateTimeout = null;
      await this.updateDevices();
      this.scheduleUpdate();
    }, this.config.interval * 1e3);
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
  getCallbackHost() {
    const configured = (this.config.callbackHost || "").toString().trim();
    if (configured) {
      if (configured.includes(":") && !configured.startsWith("[")) {
        return `[${configured}]`;
      }
      return configured;
    }
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const addr of interfaces[name] || []) {
        const family = String(addr.family);
        const isV4 = family === "IPv4" || family === "4";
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
  async updateBridgeInfo() {
    this.lastBridgeInfo = Date.now();
    await this.requestClient({
      method: "get",
      url: `http://${this.config.bridgeip}/${this.apiVersion}/bridge`,
      headers: {
        accept: "*/*",
        api_token: this.hashedAPIKey()
      }
    }).then(async (res) => {
      this.log.debug(JSON.stringify(res.data));
      await this.ensureDevice("bridge", res.data.name || "Bridge", {}, true);
      await this.writeFields("bridge", res.data, import_objects.BRIDGE_FIELDS);
    }).catch((error) => this.logRequestError(error, "Bridge info"));
  }
  /**
   * Reads the bridge info again a few seconds after the bridge reported a new cloud connection,
   * which happens after every restart (firmware update). Several events within that time read once.
   */
  scheduleBridgeInfo() {
    if (this.isUnloading) {
      return;
    }
    this.bridgeInfoTimeout && this.clearTimeout(this.bridgeInfoTimeout);
    this.bridgeInfoTimeout = this.setTimeout(() => {
      this.bridgeInfoTimeout = null;
      void this.updateBridgeInfo();
    }, 10 * 1e3);
  }
  /**
   * Reads the bridge and all locks and creates/updates their objects.
   *
   */
  async getDeviceList() {
    this.log.info(`Getting devices from bridge ${this.config.bridgeip}`);
    await this.updateBridgeInfo();
    if (this.bridgeReachable === false) {
      return;
    }
    await this.requestClient({
      method: "get",
      url: `http://${this.config.bridgeip}/${this.apiVersion}/lock`,
      headers: {
        accept: "*/*",
        api_token: this.hashedAPIKey()
      }
    }).then(async (res) => {
      this.log.debug(JSON.stringify(res.data));
      this.log.info(`Found ${res.data.length} devices`);
      for (const device of res.data) {
        const id = device.id.toString().replace(this.FORBIDDEN_CHARS, "_");
        await this.setupDevice(id, device);
        await this.writeDevice(id, device);
      }
    }).catch((error) => this.logRequestError(error, "Lock list"));
  }
  /**
   * Creates the objects of a device once per run: at start, or with the first successful poll
   * for a lock that was added later or could not be read at start.
   *
   * @param id device id
   * @param device device of GET /lock
   */
  async setupDevice(id, device) {
    var _a;
    if (this.setupDone.has(id)) {
      return;
    }
    this.setupDone.add(id);
    try {
      await this.ensureDevice(
        id,
        device.name || `${import_objects.DEVICE_TYPES[(_a = device.type) != null ? _a : -1] || "Device"} ${id}`,
        { type: device.type },
        true
      );
      if (device.type !== 2 && device.type !== 4) {
        return;
      }
      await this.createRemoteObjects(id);
      await this.createLastActionObjects(id);
    } catch (error) {
      this.setupDone.delete(id);
      throw error;
    }
    if (this.config.pinManagement) {
      this.pinManager.addLock(id);
      if (this.pinManagerStarted) {
        this.pinManager.load(id, true).catch((e) => this.log[(0, import_bridgeStatus.isUnreachable)(e) ? "debug" : "warn"](`PIN management ${id}: ${e.message}`));
      }
    } else if (this.config.loadPinAliases !== false) {
      this.loadPinAliases(id).catch((e) => this.log.debug(`PIN list: ${String(e)}`));
    }
  }
  /**
   * Removes objects of older adapter versions and converts locks/keypads from channel to device.
   *
   */
  async migrateObjects() {
    const prefix = `${this.namespace}.`;
    let objects;
    try {
      objects = await this.getAdapterObjectsAsync();
    } catch (error) {
      this.log.warn(`Cannot read objects for migration: ${error.message}`);
      return;
    }
    for (const [fullId, obj] of Object.entries(objects)) {
      const id = fullId.substring(prefix.length);
      const parts = id.split(".");
      if (parts.length === 1 && obj.type === "channel" && id !== "info") {
        const typeState = await this.getStateAsync(`${id}.deviceType`).catch(() => null);
        const type = typeState ? Number(typeState.val) : NaN;
        const name = obj.common && obj.common.name ? obj.common.name : `${import_objects.DEVICE_TYPES[type] || "Device"} ${id}`;
        await this.extendObjectAsync(id, { type: "device", common: { name } });
      }
      if (parts.length === 2 && obj.type === "state") {
        const def = (parts[0] === "bridge" ? import_objects.BRIDGE_FIELDS : import_objects.DEVICE_FIELDS)[parts[1]];
        if (def) {
          await this.extendObjectAsync(id, { common: this.fieldCommon(def) });
        }
      }
      const sub = parts.slice(1).join(".");
      if (parts.length > 1 && import_objects.OBSOLETE_STATES.includes(sub)) {
        await this.delObjectAsync(id);
        if (sub === "remote.lock") {
          this.log.warn(
            `${id} was removed. Use ${parts[0]}.remote.open instead: true = unlock, false = lock (ioBroker role switch.lock)`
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
  async ensureDevice(id, name, native, rename) {
    if (this.knownObjects.has(id) && !rename) {
      return;
    }
    if (!rename) {
      const existing = await this.getObjectAsync(id);
      if (existing && existing.type === "device" && existing.common && existing.common.name) {
        this.knownObjects.add(id);
        return;
      }
    }
    await this.extendObjectAsync(id, { type: "device", common: { name }, native });
    this.knownObjects.add(id);
  }
  /**
   * Creates an object once per adapter run (extendObject keeps user changes like custom settings).
   *
   * @param id object id
   * @param obj object definition
   */
  async ensureObject(id, obj) {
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
  async writeFields(base, data, fields) {
    for (const [key, value] of Object.entries(data)) {
      if (value == null || import_objects.IGNORED_KEYS.has(key)) {
        continue;
      }
      if (key === "deviceSettings" && typeof value === "object") {
        await this.ensureObject(`${base}.deviceSettings`, {
          type: "channel",
          common: { name: "Device settings (change them in the Tedee app)" },
          native: {}
        });
        await this.writeFields(`${base}.deviceSettings`, value, import_objects.SETTINGS_FIELDS);
        continue;
      }
      const def = fields[key] || (0, import_objects.genericField)(key, value);
      if (!def) {
        continue;
      }
      const id = `${base}.${key.replace(this.FORBIDDEN_CHARS, "_")}`;
      await this.ensureObject(id, { type: "state", common: this.fieldCommon(def), native: {} });
      const val = def.convert ? def.convert(value) : value;
      await this.setStateChangedAsync(id, val, true);
    }
  }
  /**
   * Builds common of a read-only state from a field definition.
   *
   * @param def field definition
   * @returns common
   */
  fieldCommon(def) {
    const common = { name: def.name, type: def.type, role: def.role, read: true, write: false };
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
  async writeDevice(id, data) {
    await this.writeFields(id, data, import_objects.DEVICE_FIELDS);
    if (typeof data.state !== "number") {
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
  async restoreOpen(id) {
    var _a;
    this.pendingOpen.delete(id);
    await this.setStateAsync(`${id}.remote.open`, (_a = this.lastOpen[id]) != null ? _a : null, true);
  }
  /**
   * Creates the command states of a lock.
   *
   * @param id device id
   */
  async createRemoteObjects(id) {
    await this.ensureObject(`${id}.remote`, { type: "channel", common: { name: "Commands" }, native: {} });
    const remotes = {
      // ioBroker role switch.lock means true = open/unlocked, false = locked.
      // Together with button.open.door this is the "lock" template of the type-detector (Alexa, HomeKit, Material).
      open: {
        name: "Unlock (true) / lock (false)",
        type: "boolean",
        role: "switch.lock",
        read: true,
        write: true
      },
      unlock: {
        name: "Unlock with mode",
        type: "number",
        role: "level",
        read: true,
        write: true,
        def: 0,
        states: { 0: "Normal", 2: "Force", 3: "Without auto pull spring", 4: "Unlock or pull spring" }
      },
      pull: {
        name: "Pull the latch (open the door)",
        type: "boolean",
        role: "button.open.door",
        read: false,
        write: true
      },
      refresh: { name: "Read the lock data now", type: "boolean", role: "button", read: false, write: true }
    };
    for (const [command, common] of Object.entries(remotes)) {
      await this.ensureObject(`${id}.remote.${command}`, { type: "state", common, native: {} });
    }
  }
  /**
   * Starts the local webhook server and registers it at the bridge.
   *
   */
  async startWebhooks() {
    const port = await this.getPortAsync(29170);
    const host = this.getCallbackHost();
    if (!host) {
      this.log.error(
        'No callback address found, cannot start webhooks. Please set "Callback host" in the instance settings'
      );
      return;
    }
    this.callbackHost = host;
    this.webhookServer = http.createServer((req, res) => this.onWebhookRequest(req, res));
    this.webhookServer.on("error", (error) => this.log.error(`Webhook server: ${error.message}`));
    this.webhookServer.listen(port, () => {
      this.log.info(`Webhooks listening on port ${port} (IPv4 + IPv6)`);
    });
    this.webhookPort = port;
    await this.registerWebhook();
  }
  /**
   * Registers the webhook, a second call waits for the running registration.
   */
  registerWebhook() {
    var _a;
    (_a = this.registering) != null ? _a : this.registering = this.doRegisterWebhook().finally(() => {
      this.registering = null;
    });
    return this.registering;
  }
  /**
   * Removes old registrations of this adapter and registers the webhook at the bridge.
   *
   */
  async doRegisterWebhook() {
    this.webhookRegistered = false;
    const host = this.callbackHost;
    const port = this.webhookPort;
    await this.cleanWebhooks();
    if (this.bridgeReachable === false) {
      return;
    }
    await this.sleep(1500);
    if (this.isUnloading) {
      return;
    }
    this.log.info(`Registering webhook http://${host}:${port}/webhook`);
    await this.requestClient({
      method: "post",
      url: `http://${this.config.bridgeip}/${this.apiVersion}/callback`,
      // webhook (un)registration also runs on stop, it must not wait behind a long PIN list
      priority: true,
      headers: {
        accept: "*/*",
        api_token: this.hashedAPIKey(),
        "Content-Type": "application/json"
      },
      data: {
        url: `http://${host}:${port}/webhook`,
        headers: []
      }
    }).then((res) => {
      this.log.debug(JSON.stringify(res.data));
      this.webhookRegistered = true;
      this.webhookErrorLogged = false;
      this.log.info("Webhook registered");
    }).catch((error) => {
      if ((0, import_bridgeStatus.isUnreachable)(error)) {
        return;
      }
      if (this.webhookErrorLogged) {
        this.log.debug(`Webhook registration: ${error.message}`);
        return;
      }
      this.webhookErrorLogged = true;
      this.log.error("Couldn't register webhook. The adapter tries again after the next successful update.");
      this.logRequestError(error, "Webhook registration");
    });
  }
  /**
   * Handles a request of the bridge on the webhook server.
   * Only `POST /webhook` with a JSON body (max. 64 kB) is accepted.
   *
   * @param req incoming request
   * @param res response
   */
  onWebhookRequest(req, res) {
    if (req.method !== "POST" || (req.url || "").split("?")[0] !== "/webhook") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (error) => this.log.debug(`Webhook request: ${error.message}`));
    req.on("end", () => {
      if (res.writableEnded) {
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end("OK");
      const raw = Buffer.concat(chunks).toString("utf8");
      this.log.debug(raw);
      let body;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch (error) {
        this.log.warn(`Invalid webhook payload: ${String(error)}`);
        return;
      }
      this.handleWebhook(body).catch((error) => this.log.warn(`Webhook: ${error.message}`));
    });
  }
  /**
   * Processes a webhook event of the bridge.
   *
   * @param body parsed webhook body
   */
  async handleWebhook(body) {
    if (this.firstWebhook == null) {
      this.firstWebhook = Date.now();
      this.log.info("Webhook connected successfully");
    }
    if (!body || !body.data) {
      return;
    }
    const data = body.data;
    const rawId = data.deviceId;
    if (rawId && (typeof rawId === "number" || typeof rawId === "string")) {
      const deviceId = String(rawId).replace(this.FORBIDDEN_CHARS, "_");
      const type = Number(data.deviceType);
      await this.ensureDevice(deviceId, `${import_objects.DEVICE_TYPES[type] || "Device"} ${deviceId}`, { type });
      await this.writeDevice(deviceId, data);
      if (body.event === "lock-status-changed") {
        await this.handleLastAction(deviceId, data).catch((e) => this.log.warn(`lastAction: ${String(e)}`));
      }
    } else {
      await this.writeFields("bridge", data, import_objects.BRIDGE_FIELDS);
      if (body.event === "backend-connection-changed") {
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
  isOwnWebhook(url) {
    if (!url || !this.callbackHost) {
      return false;
    }
    try {
      const parsed = new URL(url);
      return parsed.hostname === this.callbackHost && parsed.pathname === "/webhook";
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
  async cleanWebhooks() {
    if (!this.config.bridgeip || !this.config.token) {
      return;
    }
    await this.requestClient({
      method: "get",
      url: `http://${this.config.bridgeip}/${this.apiVersion}/callback`,
      // webhook (un)registration also runs on stop, it must not wait behind a long PIN list
      priority: true,
      headers: {
        accept: "*/*",
        api_token: this.hashedAPIKey()
      }
    }).then(async (res) => {
      this.log.debug(JSON.stringify(res.data));
      const webhooks = Array.isArray(res.data) ? res.data : [];
      for (const webhook of webhooks) {
        if (!this.isOwnWebhook(webhook.url)) {
          this.log.debug(`Keeping foreign webhook ${webhook.id} ${webhook.url}`);
          continue;
        }
        this.log.info(`Deleting webhook ${webhook.id} ${webhook.url}`);
        await this.sleep(500);
        await this.requestClient({
          method: "delete",
          url: `http://${this.config.bridgeip}/${this.apiVersion}/callback/${webhook.id}`,
          priority: true,
          headers: {
            accept: "*/*",
            api_token: this.hashedAPIKey()
          }
        }).then((res2) => {
          this.log.debug(JSON.stringify(res2.data));
          this.log.info("Webhook deleted");
        }).catch((error) => this.logRequestError(error, "Delete webhook"));
      }
    }).catch((error) => this.logRequestError(error, "Webhook list"));
  }
  /**
   * Creates the lastAction channel of a lock.
   *
   * @param id device id
   */
  async createLastActionObjects(id) {
    await this.extendObjectAsync(`${id}.lastAction`, {
      type: "channel",
      common: { name: "Last action (who / how the lock was operated)" },
      native: {}
    });
    const lastActionStates = [
      { id: "action", name: "Action", type: "string", role: "text" },
      { id: "source", name: "Source (how)", type: "number", role: "value", states: this.actionSources },
      { id: "sourceName", name: "Source name", type: "string", role: "text" },
      { id: "userId", name: "User / PIN / fingerprint id", type: "number", role: "value" },
      { id: "pinAlias", name: "PIN alias (keypad only)", type: "string", role: "text" }
    ];
    for (const state of lastActionStates) {
      await this.extendObjectAsync(`${id}.lastAction.${state.id}`, {
        type: "state",
        common: {
          name: state.name,
          type: state.type,
          role: state.role,
          read: true,
          write: false,
          states: state.states
        },
        native: {}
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
  async handleLastAction(id, data) {
    if (!data || data.state == null || data.source == null) {
      return;
    }
    const now = Date.now();
    const recent = now - (this.lastActionTime[id] || 0) < 15 * 1e3;
    const previous = this.lastLockState[id];
    const state = Number(data.state);
    this.lastLockState[id] = state;
    let action = null;
    if (state === 4) {
      action = "unlock";
    } else if (state === 5) {
      action = "lock";
    } else if (state === 8 && !recent) {
      action = "pull";
    } else if (Number(data.source) === 0 && state !== previous) {
      if (state === 6) {
        action = "lock";
      } else if (state === 2 && previous !== 7 && previous !== 8) {
        action = "unlock";
      } else if (state === 7) {
        action = "pull";
      }
    }
    if (!action) {
      return;
    }
    this.lastActionTime[id] = now;
    const source = Number(data.source);
    const userId = data.user_id == null || Number(data.user_id) < 0 ? null : Number(data.user_id);
    let pinAlias = "";
    if (userId != null && this.pinSources.includes(source) && this.config.loadPinAliases !== false) {
      pinAlias = await this.getPinAlias(id, userId);
    }
    await this.setStateAsync(`${id}.lastAction.source`, source, true);
    await this.setStateAsync(`${id}.lastAction.sourceName`, this.actionSources[source] || `Unknown (${source})`, true);
    await this.setStateAsync(`${id}.lastAction.userId`, userId, true);
    await this.setStateAsync(`${id}.lastAction.pinAlias`, pinAlias, true);
    await this.setStateAsync(`${id}.lastAction.action`, action, true);
  }
  /**
   * Returns the alias of a PIN, reloads the PIN list once if the id is unknown.
   *
   * @param id device id
   * @param pinId PIN id (user_id of the webhook)
   * @returns alias of the PIN or empty string if unknown
   */
  async getPinAlias(id, pinId) {
    let cache = this.pinCache[id];
    if (!cache || cache.aliases[pinId] == null) {
      await this.loadPinAliases(id).catch((e) => this.log.debug(`PIN list: ${String(e)}`));
      cache = this.pinCache[id];
    }
    return cache && cache.aliases[pinId] || "";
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
  async loadPinAliases(id) {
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
      method: "get",
      url: `http://${this.config.bridgeip}/${this.apiVersion}/lock/${id}/pin`,
      params: cache.listVersion ? { listVersion: cache.listVersion } : void 0,
      headers: { accept: "*/*", api_token: this.hashedAPIKey() },
      timeout: 2 * 60 * 1e3,
      validateStatus: (status) => status >= 200 && status < 300 || status === 304
    }).then((res) => {
      if (res.status === 304) {
        return;
      }
      const pins = res.data && Array.isArray(res.data.pins) ? res.data.pins : [];
      const aliases = {};
      for (const pin of pins) {
        if (pin && pin.id != null) {
          aliases[pin.id] = pin.alias || "";
        }
      }
      cache.aliases = aliases;
      cache.listVersion = Number(res.data.listVersion) || 0;
      this.log.info(`Loaded ${pins.length} PIN aliases for lock ${id}`);
    }).catch((error) => {
      var _a;
      const status = (_a = error.response) == null ? void 0 : _a.status;
      if (status === 400 || status === 404) {
        cache.supported = false;
        this.log.info("Bridge does not support the PIN API, lastAction.pinAlias stays empty");
        return;
      }
      this.log.debug(`Could not load PIN list: ${String(error)}`);
    }).finally(() => {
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
  setBridgeReachable(reachable, error) {
    const before = this.bridgeReachable;
    this.bridgeReachable = reachable;
    this.setStateChanged("info.connection", reachable, true);
    if (reachable) {
      if (before === false && !this.isUnloading) {
        this.log.info(`Bridge ${this.config.bridgeip} is reachable again`);
        this.onBridgeBack();
      }
      return;
    }
    if (before !== false && !this.isUnloading) {
      this.log.error(
        `Bridge not reachable at ${this.config.bridgeip} (${error && error.code || "no answer"}). Please check the IP address in the instance settings (best: give the bridge a fixed IP address in your router), that the bridge is powered and in the WiFi, and that the local API is enabled in the Tedee app. The adapter keeps trying.`
      );
    }
  }
  /**
   * Catches up on what failed while the bridge was unreachable: device list, webhook, PINs.
   */
  onBridgeBack() {
    if (this.recovering) {
      return;
    }
    this.recovering = (async () => {
      if (this.setupDone.size === 0) {
        await this.getDeviceList();
      }
      if (this.webhookServer) {
        await this.registerWebhook();
      }
      if (this.config.pinManagement) {
        for (const lockId of Object.keys(this.pinManager.locks)) {
          await this.pinManager.load(lockId, false).catch((e) => this.logRequestError(e, `PIN list ${lockId}`, "warn"));
        }
      }
    })().catch((e) => this.log.warn(`Bridge reconnect: ${e.message}`)).finally(() => {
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
  logRequestError(error, context, level = "error") {
    if ((0, import_bridgeStatus.isUnreachable)(error)) {
      this.log.debug(`${context}: ${error == null ? void 0 : error.code}`);
      return;
    }
    this.log[level](`${context}: ${(error == null ? void 0 : error.message) || String(error)}`);
    if (error == null ? void 0 : error.response) {
      this.log[level](JSON.stringify(error.response.data));
    }
  }
  /**
   * Waits without the adapter timer: must also work while the adapter is unloading.
   *
   * @param ms milliseconds
   */
  async sleep(ms) {
    await (0, import_promises.setTimeout)(ms);
  }
  /**
   * Builds the api_token header: SHA256(token + timestamp) + timestamp.
   *
   * @returns token for one request
   */
  hashedAPIKey = () => {
    const timestamp = Date.now();
    const hash = crypto.createHash("sha256").update(this.config.token + timestamp).digest("hex");
    return hash + timestamp;
  };
  /**
   * Backup poll of all locks (the webhooks deliver changes right away).
   */
  async updateDevices() {
    if (Date.now() - (this.lastBridgeInfo || 0) > 60 * 60 * 1e3) {
      await this.updateBridgeInfo();
    }
    await this.requestClient({
      method: "get",
      url: `http://${this.config.bridgeip}/${this.apiVersion}/lock`,
      headers: {
        "Content-Type": "application/json",
        api_token: this.hashedAPIKey()
      }
    }).then(async (res) => {
      this.log.debug(JSON.stringify(res.data));
      for (const device of res.data) {
        const id = device.id.toString().replace(this.FORBIDDEN_CHARS, "_");
        await this.setupDevice(id, device);
        await this.writeDevice(id, device);
        if (this.pendingOpen.has(id) && !MOVING_STATES.includes(Number(device.state))) {
          await this.restoreOpen(id);
        }
      }
      this.tokenErrors = 0;
      if (this.webhookServer && !this.webhookRegistered && !this.recovering && !this.isUnloading) {
        await this.registerWebhook();
      }
      if (this.config.pinManagement) {
        await this.pinManager.updateActive();
      }
    }).catch((error) => {
      if (error.code === "ECONNRESET") {
        this.log.info("Bridge is busy. Cannot handle more requests");
        return;
      }
      if (error.response && error.response.status === 401) {
        this.tokenErrors = (this.tokenErrors || 0) + 1;
        if (this.tokenErrors < 3) {
          this.log.debug(`Update: token rejected (${this.tokenErrors}), bridge probably restarting`);
        } else if (this.tokenErrors === 3) {
          this.log.error(
            "The bridge rejects the API token. Please check the token in the instance settings (Tedee app: bridge -> Settings -> API) and that the time of the bridge is correct."
          );
        }
        return;
      }
      this.logRequestError(error, "Update", "warn");
    });
  }
  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback callback of js-controller, must be called in any case
   */
  async onUnload(callback) {
    try {
      this.isUnloading = true;
      this.refreshTimeout && this.clearTimeout(this.refreshTimeout);
      this.updateTimeout && this.clearTimeout(this.updateTimeout);
      this.bridgeInfoTimeout && this.clearTimeout(this.bridgeInfoTimeout);
      await this.sleep(500);
      await this.cleanWebhooks();
      if (this.webhookServer) {
        this.webhookServer.close();
        this.webhookServer.closeAllConnections();
      }
      await this.setState("info.connection", false, true);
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
  async onStateChange(id, state) {
    if (!state || state.ack) {
      return;
    }
    const parts = id.split(".");
    const deviceId = parts[2];
    if (parts[3] === "pins") {
      if (this.config.pinManagement) {
        await this.pinManager.handleStateChange(deviceId, parts.slice(4));
      }
      if (await this.getObjectAsync(id)) {
        await this.setStateAsync(id, state.val, true);
      }
      return;
    }
    if (parts[3] !== "remote") {
      return;
    }
    let command;
    let mode = 0;
    switch (parts[4]) {
      case "refresh":
        if (state.val) {
          await this.updateDevices();
        }
        await this.setStateAsync(id, state.val, true);
        return;
      case "open":
        command = state.val ? "unlock" : "lock";
        break;
      case "unlock":
        command = "unlock";
        mode = typeof state.val === "number" ? state.val : Number(state.val) || 0;
        break;
      case "pull":
        if (!state.val) {
          await this.setStateAsync(id, state.val, true);
          return;
        }
        command = "pull";
        break;
      default:
        return;
    }
    const headers = {
      accept: "*/*",
      api_token: this.hashedAPIKey()
    };
    if (command === "unlock") {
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
      method: "POST",
      url,
      headers,
      priority: true,
      // a lock command is repeated after 503 and, for lock/unlock, after a reset
      // connection (ECONNRESET): Bridge API 1.20 says the busy bridge "answers a new one with 503 …
      // or resets a waiting connection. Retry after a short delay in both cases." Lock and unlock
      // twice leave the same state; pull is not repeated after a reset, a second pull would open the
      // door again. Other errors (405, 406, timeout) do not prove that the motor did not move.
      retryPolicy: {
        retries: 3,
        retryCondition: (error) => !!error.response && error.response.status === 503 || command !== "pull" && !error.response && error.code === "ECONNRESET",
        retryDelay: () => 1e3
      }
    }).then((res) => {
      this.log.info(`Command ${command} sent to lock ${deviceId}`);
      this.log.debug(`Bridge response ${res.status}: ${JSON.stringify(res.data)}`);
      return true;
    }).catch((error) => {
      if ((0, import_bridgeStatus.isUnreachable)(error)) {
        this.log.warn(`Command ${command} for lock ${deviceId} not sent: bridge not reachable`);
        return false;
      }
      if (!error.response && error.code === "ECONNRESET") {
        this.log.warn(
          `Command ${command} for lock ${deviceId} failed: connection reset by the busy bridge, please try again`
        );
        return false;
      }
      if (error.response && error.response.status === 406) {
        const reason = (0, import_bleError.describeBleError)(error.response.data);
        this.log.warn(`Command ${command} for lock ${deviceId} refused by the lock${reason ? `: ${reason}` : ""}`);
        this.log.debug(`Bridge response 406: ${JSON.stringify(error.response.data)}`);
        return false;
      }
      this.logRequestError(error, `Command ${command} for lock ${deviceId}`);
      return false;
    });
    if (parts[4] !== "open") {
      await this.setStateAsync(id, parts[4] === "unlock" ? mode : state.val, true);
    } else if (sent) {
      this.pendingOpen.add(deviceId);
    } else {
      await this.restoreOpen(deviceId);
    }
    this.refreshTimeout && this.clearTimeout(this.refreshTimeout);
    this.refreshTimeout = this.setTimeout(() => {
      void this.updateDevices();
    }, 10 * 1e3);
  }
}
if (require.main !== module) {
  module.exports = (options) => new Tedee(options);
} else {
  (() => new Tedee())();
}
//# sourceMappingURL=main.js.map
