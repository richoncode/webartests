#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const root = __dirname;
const data = JSON.parse(fs.readFileSync(path.join(root, "sim-data.json"), "utf8"));

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok:", msg);
  }
}

assert(Array.isArray(data.iterations) && data.iterations.length === 3, "three agent iterations");
assert(Array.isArray(data.presets) && data.presets.length === 12, "twelve gain/filter presets");
assert(/ngspice/i.test(data.meta.simulator), "metadata names ngspice");

const [i1, i2, i3] = data.iterations;
assert(i1.specs.pass.gain === false && i1.specs.pass.power === false, "iteration 1 fails gain and power");
assert(i1.specs.cmrr60_db < 80, "iteration 1 CMRR below 80 dB");
assert(i2.specs.pass.gain === true && i2.specs.pass.passband === true, "iteration 2 hits gain and passband");
assert(i2.specs.pass.power === false, "iteration 2 still over the power budget");
assert(i3.specs.all_pass === true, "iteration 3 passes every spec");
assert(i3.specs.power_mW < 10, "iteration 3 power under 10 mW");
assert(i3.tran.cm.t.length === i3.tran.clean.t.length, "transient grids line up");
assert(i3.ac.f[0] <= 1.01 && i3.ac.f[i3.ac.f.length - 1] >= 9990, "AC sweep covers 1 Hz to 10 kHz");

for (const it of data.iterations) {
  const net = path.join(root, it.netlist_file);
  assert(fs.existsSync(net), "netlist exists: " + it.netlist_file);
  const txt = fs.readFileSync(net, "utf8");
  assert(txt.includes("XU1") && txt.includes(".tran"), it.id + " netlist has the IA and a transient");
}

const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
assert(html.includes("Download Post Image"), "page has a post-image download");
assert(html.includes("ngspice"), "page is transparent about ngspice");
assert(html.includes("My Results"), "page has a My Results section");
assert(html.includes("LTspice 26.1.1"), "page names the LTspice MCP versions");

if (process.exitCode) {
  console.error("sim-data tests failed");
  process.exit(1);
}
console.log("all checks passed");
