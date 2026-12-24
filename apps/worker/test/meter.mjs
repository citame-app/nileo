import { AsyncLocalStorage } from "node:async_hooks";
import worker, { Salon as Application } from "./worker.mjs";
export default worker;

// Miniflare loads this wrapper only for local measurements. The deployed module stays unchanged.
export class Salon extends Application {
  #http = new AsyncLocalStorage();
  #cursors = [];
  #alarms = 0;
  #requests = 0;

  constructor(ctx, env) {
    super(ctx, env);
    const { storage } = ctx;
    const sql = storage.sql;
    const execute = sql.exec.bind(sql);
    sql.exec = (...args) => {
      const cursor = execute(...args);
      if (this.#http.getStore()) this.#cursors.push(cursor);
      return cursor;
    };
    const arm = storage.setAlarm.bind(storage);
    storage.setAlarm = (...args) => {
      if (this.#http.getStore()) this.#alarms++;
      return arm(...args);
    };
  }

  async fetch(req) {
    if (req.url === "https://meter.invalid/stats") {
      let rowsRead = 0,
        rowsWritten = 0;
      for (const cursor of this.#cursors) {
        rowsRead += cursor.rowsRead;
        rowsWritten += cursor.rowsWritten;
      }
      const result = {
        requests: this.#requests,
        statements: this.#cursors.length,
        rowsRead,
        rowsWritten,
        setAlarm: this.#alarms,
        bytes: this.ctx.storage.sql.databaseSize,
      };
      this.#requests = this.#alarms = this.#cursors.length = 0;
      return Response.json(result);
    }
    this.#requests++;
    return this.#http.run(true, () => super.fetch(req));
  }
}
