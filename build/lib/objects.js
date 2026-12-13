"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var objects_exports = {};
__export(objects_exports, {
  BRIDGE_FIELDS: () => BRIDGE_FIELDS,
  DEVICE_FIELDS: () => DEVICE_FIELDS,
  DEVICE_TYPES: () => DEVICE_TYPES,
  DOOR_STATES: () => DOOR_STATES,
  IGNORED_KEYS: () => IGNORED_KEYS,
  LOCK_STATES: () => LOCK_STATES,
  OBSOLETE_STATES: () => OBSOLETE_STATES,
  SETTINGS_FIELDS: () => SETTINGS_FIELDS,
  genericField: () => genericField,
  toBool: () => toBool
});
module.exports = __toCommonJS(objects_exports);
const toBool = (value) => value === true || value === 1 || value === "1";
const LOCK_STATES = {
  0: "Uncalibrated",
  1: "Calibrating",
  2: "Unlocked",
  3: "Semi locked",
  4: "Unlocking",
  5: "Locking",
  6: "Locked",
  7: "Pulled",
  8: "Pulling",
  9: "Unknown",
  18: "Updating",
  255: "Unpulling"
};
const DEVICE_TYPES = {
  1: "Bridge",
  2: "Lock PRO",
  3: "Keypad",
  4: "Lock GO",
  5: "Gate",
  6: "Dry Contact",
  8: "Door Sensor",
  10: "Keypad PRO"
};
const DOOR_STATES = {
  0: "Not paired",
  1: "Disconnected",
  2: "Opened",
  3: "Closed",
  4: "Uncalibrated"
};
const DEVICE_FIELDS = {
  name: { name: "Name", type: "string", role: "info.name" },
  type: { name: "Device type", type: "number", role: "value", states: DEVICE_TYPES },
  id: { name: "Device id", type: "number", role: "value" },
  serialNumber: { name: "Serial number", type: "string", role: "info.serial" },
  isConnected: { name: "Connected to the bridge", type: "boolean", role: "indicator.reachable", convert: toBool },
  rssi: { name: "Signal strength", type: "number", role: "value.rssi", unit: "dBm" },
  deviceRevision: { name: "Hardware revision", type: "number", role: "value" },
  version: { name: "Firmware version", type: "string", role: "info.firmware" },
  state: { name: "Lock state", type: "number", role: "value.lock", states: LOCK_STATES },
  jammed: { name: "Jammed", type: "boolean", role: "indicator.error", convert: toBool },
  doorState: { name: "Door sensor", type: "number", role: "value", states: DOOR_STATES },
  batteryLevel: { name: "Battery level", type: "number", role: "value.battery", unit: "%" },
  isCharging: { name: "Charging", type: "boolean", role: "indicator", convert: toBool }
};
const SETTINGS_FIELDS = {
  autoLockEnabled: { name: "Auto lock", type: "boolean", role: "indicator", convert: toBool },
  autoLockDelay: { name: "Auto lock delay", type: "number", role: "value", unit: "s" },
  autoLockImplicitEnabled: {
    name: "Auto lock after closing the door",
    type: "boolean",
    role: "indicator",
    convert: toBool
  },
  autoLockImplicitDelay: { name: "Auto lock delay after closing the door", type: "number", role: "value", unit: "s" },
  pullSpringEnabled: { name: "Pull spring", type: "boolean", role: "indicator", convert: toBool },
  pullSpringDuration: { name: "Pull spring duration", type: "number", role: "value", unit: "s" },
  autoPullSpringEnabled: { name: "Auto pull spring after unlock", type: "boolean", role: "indicator", convert: toBool },
  postponedLockEnabled: { name: "Postponed lock", type: "boolean", role: "indicator", convert: toBool },
  postponedLockDelay: { name: "Postponed lock delay", type: "number", role: "value", unit: "s" },
  buttonLockEnabled: { name: "Lock with the button", type: "boolean", role: "indicator", convert: toBool },
  buttonUnlockEnabled: { name: "Unlock with the button", type: "boolean", role: "indicator", convert: toBool }
};
const BRIDGE_FIELDS = {
  name: { name: "Name", type: "string", role: "info.name" },
  serialNumber: { name: "Serial number", type: "string", role: "info.serial" },
  ssid: { name: "WiFi network", type: "string", role: "text" },
  isConnected: { name: "Connected to the Tedee cloud", type: "boolean", role: "indicator", convert: toBool },
  version: { name: "Firmware version", type: "string", role: "info.firmware" },
  wifiVersion: { name: "WiFi firmware version", type: "string", role: "text" },
  currentTime: { name: "Bridge time", type: "string", role: "date" }
};
const IGNORED_KEYS = /* @__PURE__ */ new Set(["deviceId", "deviceType", "source", "user_id"]);
const OBSOLETE_STATES = ["remote.lock", "source", "user_id", "deviceId", "deviceType"];
function genericField(key, value) {
  if (typeof value === "number") {
    return { name: key, type: "number", role: "value" };
  }
  if (typeof value === "boolean") {
    return { name: key, type: "boolean", role: "indicator" };
  }
  if (typeof value === "string") {
    return { name: key, type: "string", role: "text" };
  }
  return null;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BRIDGE_FIELDS,
  DEVICE_FIELDS,
  DEVICE_TYPES,
  DOOR_STATES,
  IGNORED_KEYS,
  LOCK_STATES,
  OBSOLETE_STATES,
  SETTINGS_FIELDS,
  genericField,
  toBool
});
//# sourceMappingURL=objects.js.map
