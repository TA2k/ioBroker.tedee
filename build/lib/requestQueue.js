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
var requestQueue_exports = {};
__export(requestQueue_exports, {
  RequestQueue: () => RequestQueue
});
module.exports = __toCommonJS(requestQueue_exports);
class RequestQueue {
  high = [];
  normal = [];
  running = false;
  /**
   * Adds a request to the queue.
   *
   * @param fn starts the request
   * @param priority true: run before all waiting background requests
   * @returns result of fn
   */
  run(fn, priority) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve: (value) => resolve(value), reject };
      (priority ? this.high : this.normal).push(job);
      this.next();
    });
  }
  /**
   * Starts the next waiting request if none is running.
   */
  next() {
    if (this.running) {
      return;
    }
    const job = this.high.shift() || this.normal.shift();
    if (!job) {
      return;
    }
    this.running = true;
    Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
      this.running = false;
      this.next();
    });
  }
  /**
   * Number of waiting (not yet started) requests.
   *
   * @returns waiting requests
   */
  get size() {
    return this.high.length + this.normal.length;
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  RequestQueue
});
//# sourceMappingURL=requestQueue.js.map
