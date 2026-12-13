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
var retry_exports = {};
__export(retry_exports, {
  exponentialDelay: () => exponentialDelay,
  retryAfter: () => retryAfter,
  sendWithRetry: () => sendWithRetry
});
module.exports = __toCommonJS(retry_exports);
var import_promises = require("node:timers/promises");
function retryAfter(error) {
  var _a, _b;
  const header = (_b = (_a = error == null ? void 0 : error.response) == null ? void 0 : _a.headers) == null ? void 0 : _b["retry-after"];
  if (typeof header !== "string" && typeof header !== "number" || header === "") {
    return 0;
  }
  let ms = (Number(header) || 0) * 1e3;
  if (ms === 0) {
    ms = (new Date(String(header)).valueOf() || 0) - Date.now();
  }
  return Math.max(0, ms);
}
function exponentialDelay(attempt, error) {
  const delay = Math.max(2 ** attempt * 100, retryAfter(error));
  return delay + delay * 0.2 * Math.random();
}
async function sendWithRetry(send, request, policy, onRetry) {
  const start = Date.now();
  const current = { ...request };
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(current);
    } catch (e) {
      const error = e;
      if (attempt > policy.retries || !policy.retryCondition(error)) {
        throw error;
      }
      const delay = policy.retryDelay(attempt, error);
      if (request.timeout) {
        const remaining = request.timeout - (Date.now() - start) - delay;
        if (remaining <= 0) {
          throw error;
        }
        current.timeout = remaining;
      }
      onRetry == null ? void 0 : onRetry(attempt, error, current);
      await (0, import_promises.setTimeout)(delay);
    }
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  exponentialDelay,
  retryAfter,
  sendWithRetry
});
//# sourceMappingURL=retry.js.map
