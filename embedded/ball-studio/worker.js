// src/proto/types/guard.ts
function isObj(x) {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
var isNum = (x) => typeof x === "number" && Number.isFinite(x);
var isInt = (x) => Number.isSafeInteger(x);
var isBool = (x) => typeof x === "boolean";

// src/phone/bridge.ts
var PINGS = 20;
var TIMER_US = 100;
function wallMs() {
  return performance.timeOrigin + performance.now();
}
var isPort = (x) => typeof MessagePort !== "undefined" && x instanceof MessagePort;
function asToWorker(x) {
  if (!isObj(x)) return null;
  const { t } = x;
  if (t === "init") {
    const { bridge, persisted } = x;
    return isPort(bridge) && (persisted === null || isBool(persisted)) ? { t, bridge, persisted } : null;
  }
  if (t === "pong") {
    const { i, page } = x;
    return isInt(i) && isNum(page) ? { t, i, page } : null;
  }
  if (t === "connect") {
    const { port } = x;
    return isPort(port) ? { t, port } : null;
  }
  return null;
}
async function measureOffset(ping, now = wallMs, n = PINGS) {
  let best = null;
  for (let i = 0; i < n; i++) {
    const t0 = now();
    const page = await ping(i);
    const t1 = now();
    const rtt = t1 - t0;
    if (best === null || rtt < best.rtt) best = { rtt, off: page - (t0 + t1) / 2 };
  }
  if (best === null) throw new Error("measureOffset: no round trip");
  const half = best.rtt / 2;
  return { offset_ms: best.off, half_rtt_ms: half, page_offset_us: Math.ceil((Math.abs(best.off) + half) * 1e3) + TIMER_US };
}
var WorkerPorts = class {
  ui = /* @__PURE__ */ new Map();
  usb = null;
  errors = [];
  postUi = (conn, text) => {
    this.ui.get(conn)?.postMessage(text);
  };
  postBridge = (text) => {
    if (this.usb === null) this.errors.push("bridge: an item for the page before the USB port was given; dropped");
    else this.usb.postMessage(text);
  };
  attachUi(entry2, port) {
    const conn = entry2.connect();
    this.ui.set(conn, port);
    port.onmessage = (e) => {
      const d = e.data;
      if (typeof d === "string") this.guard(() => entry2.ui(conn, d));
      else this.errors.push(`ui ${conn}: a message that is not text; dropped`);
    };
    port.start();
    return conn;
  }
  attachBridge(entry2, port) {
    this.usb = port;
    port.onmessage = (e) => {
      const d = e.data;
      if (typeof d === "string") this.guard(() => entry2.bridge(d));
      else this.errors.push("bridge: an item that is not text; dropped");
    };
    port.start();
  }
  guard(f) {
    try {
      f();
    } catch (e) {
      this.errors.push(`entry: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
};

// src/proto/types/json.ts
function parseJson(text) {
  return JSON.parse(text);
}

// src/phone/worker.ts
var TICK_MS = 5;
var REPORT_MS = 500;
var BUNDLE = "/app";
var PING_MS = 2e3;
var START_S = 90;
var TICK_FAILS_MAX = 50;
var LARK_WHEEL = "lark-1.2.2-py3-none-any.whl";
var SHIM = `
import json, sys
if ${JSON.stringify(BUNDLE)} not in sys.path:
    sys.path.insert(0, ${JSON.stringify(BUNDLE)})

async def ui4_start(clock, post_ui, post_bridge, page_offset_us, persisted):
    import numpy, lark                              # the start test: the bundle carries both
    from host.studio.engine.drivers import pyodide_entry as PE
    e = await PE.boot(bundle=${JSON.stringify(BUNDLE)}, clock=clock, post_ui=post_ui, post_bridge=post_bridge,
                      page_offset_us=int(page_offset_us))     # L74 (4a)
    e.persisted = persisted
    return e

def ui4_drain(e):
    return json.dumps({"errors": e.errors(), "notes": e.notes()})
`;
var isFn = (x) => typeof x === "function";
var isPyodideModule = (x) => isObj(x) && isFn(x["loadPyodide"]);
var isEntry = (x) => x !== null && (typeof x === "object" || typeof x === "function") && ["connect", "ui", "bridge", "tick"].every((k) => isFn(Reflect.get(x, k)));
var post = (m) => {
  self.postMessage(m);
};
var pongs = /* @__PURE__ */ new Map();
var ports = new WorkerPorts();
var entry = null;
var dead = null;
var pendingUi = [];
var stage = "init";
function setStage(next) {
  stage = next;
  post({ t: "stage", stage: next });
}
var timers = [];
function die(why) {
  if (dead !== null) return;
  dead = why;
  for (const t of timers) clearInterval(t);
  for (const p of pendingUi.splice(0)) p.close();
  post({ t: "failed", why });
}
self.addEventListener("securitypolicyviolation", (e) => {
  const d = e instanceof SecurityPolicyViolationEvent ? `${e.effectiveDirective} (${e.blockedURI})` : "?";
  die(`CSP refused ${d} during ${stage}`);
});
async function start(bridge, persisted) {
  setStage("offset");
  const off = await measureOffset(
    (i) => new Promise((resolve, reject) => {
      pongs.set(i, resolve);
      post({ t: "ping", i });
      setTimeout(() => reject(new Error(`ping ${i}: no pong in ${PING_MS} ms`)), PING_MS);
    })
  );
  const base = new URL("./", import.meta.url);
  const pyodideUrl = new URL("pyodide/", base).href;
  setStage("pyodide");
  const mod = await import(`${pyodideUrl}pyodide.js`);
  if (!isPyodideModule(mod)) throw new Error("pyodide.js: no loadPyodide");
  const py = await mod.loadPyodide({ indexURL: pyodideUrl, fullStdLib: false });
  setStage("packages");
  await py.loadPackage(["numpy", `${pyodideUrl}${LARK_WHEEL}`], { checkIntegrity: true, messageCallback: () => void 0 });
  setStage("bundle");
  const r = await fetch(new URL("py/bundle.tar.gz", base));
  if (!r.ok) throw new Error(`py/bundle.tar.gz: ${r.status}`);
  py.unpackArchive(await r.arrayBuffer(), "gztar", { extractDir: BUNDLE });
  setStage("boot");
  await py.runPythonAsync(SHIM);
  const startFn = py.globals.get("ui4_start");
  const drainFn = py.globals.get("ui4_drain");
  if (!isFn(startFn) || !isFn(drainFn)) throw new Error("start shim missing");
  const clockS = () => (performance.timeOrigin + performance.now()) / 1e3;
  const e = await startFn(clockS, ports.postUi, ports.postBridge, off.page_offset_us, persisted);
  if (!isEntry(e)) throw new Error("boot did not return an entry");
  const tick = Reflect.get(e, "tick");
  if (!isFn(tick)) throw new Error("entry.tick");
  let lastErr = "";
  const drain = () => {
    const errors = ports.errors.splice(0);
    let notes = [];
    try {
      const out2 = drainFn(e);
      const v = typeof out2 === "string" ? parseJson(out2) : null;
      if (isObj(v) && Array.isArray(v["errors"]) && Array.isArray(v["notes"])) {
        errors.push(...v["errors"].map(String));
        notes = v["notes"].map(String);
      }
    } catch (x) {
      errors.push(`drain: ${x instanceof Error ? x.message : String(x)}`);
    }
    const out = errors.filter((x) => x !== lastErr);
    if (errors.length > 0) lastErr = errors[errors.length - 1] ?? "";
    return { errors: out, notes };
  };
  const first = drain();
  if (dead !== null) return;
  setStage("running");
  ports.attachBridge(e, bridge);
  entry = e;
  for (const p of pendingUi.splice(0)) ports.attachUi(e, p);
  let tickFails = 0;
  timers.push(
    setInterval(() => {
      try {
        tick();
        tickFails = 0;
      } catch (x) {
        const why = `tick: ${x instanceof Error ? x.message : String(x)}`;
        ports.errors.push(why);
        if (++tickFails >= TICK_FAILS_MAX) die(`the engine stopped: ${why}`);
      }
    }, TICK_MS),
    setInterval(() => {
      const d = drain();
      if (d.errors.length > 0 || d.notes.length > 0) post({ t: "report", ...d });
    }, REPORT_MS)
  );
  post({ t: "ready", ...off, notes: first.notes });
  if (first.errors.length > 0) post({ t: "report", errors: first.errors, notes: [] });
}
var started = false;
self.onmessage = (ev) => {
  const m = asToWorker(ev.data);
  if (m === null) return;
  if (m.t === "pong") {
    pongs.get(m.i)?.(m.page);
    pongs.delete(m.i);
  } else if (m.t === "connect") {
    if (dead !== null) m.port.close();
    else if (entry === null) pendingUi.push(m.port);
    else ports.attachUi(entry, m.port);
  } else if (!started) {
    started = true;
    setTimeout(() => {
      if (entry === null) die(`the start took longer than ${START_S} s (at ${stage})`);
    }, START_S * 1e3);
    start(m.bridge, m.persisted).catch((x) => {
      die(`${stage}: ${x instanceof Error ? x.message : String(x)}`);
    });
  }
};
//# sourceMappingURL=worker.js.map
