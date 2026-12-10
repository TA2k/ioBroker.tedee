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
var bridgeStatus_exports = {};
__export(bridgeStatus_exports, {
  UNREACHABLE_CODES: () => UNREACHABLE_CODES,
  isUnreachable: () => isUnreachable
});
module.exports = __toCommonJS(bridgeStatus_exports);
const UNREACHABLE_CODES = /* @__PURE__ */ new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EADDRNOTAVAIL"
]);
function isUnreachable(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const { response, code } = error;
  return !response && !!code && UNREACHABLE_CODES.has(code);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  UNREACHABLE_CODES,
  isUnreachable
});
//# sourceMappingURL=bridgeStatus.js.map
