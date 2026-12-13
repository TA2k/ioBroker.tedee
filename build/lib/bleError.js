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
var bleError_exports = {};
__export(bleError_exports, {
  BLE_ERRORS: () => BLE_ERRORS,
  describeBleError: () => describeBleError
});
module.exports = __toCommonJS(bleError_exports);
const BLE_ERRORS = {
  1: "invalid command parameters",
  2: "refused, e.g. the lock is already in this position or the PIN already exists",
  3: "lock is busy (e.g. moving), please try again",
  4: "not found",
  5: "lock or pull spring is not calibrated",
  6: "lock was just unlocked by auto-unlock",
  7: "no permission or lock time not set",
  8: "function not configured, e.g. pull spring switched off in the Tedee app",
  9: "lock is not mounted on the door",
  10: "lock was just unlocked by another operation",
  11: "memory of the lock is full",
  12: "limit reached, e.g. maximum number of PINs",
  13: "battery too low for an update"
};
function describeBleError(data) {
  if (!data || typeof data !== "object") {
    return "";
  }
  const body = data;
  const code = body["error-code"];
  if (typeof code === "number" && BLE_ERRORS[code]) {
    return BLE_ERRORS[code];
  }
  const description = body["error-description"];
  return typeof description === "string" && description ? description : "";
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BLE_ERRORS,
  describeBleError
});
//# sourceMappingURL=bleError.js.map
