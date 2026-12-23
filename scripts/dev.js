"use strict";

// Local development: starts the API, the document worker and the web
// app together with prefixed output. Ctrl+C stops all three.

const { spawn } = require("node:child_process");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

const SERVICES = [
  { name: "api", color: 36, command: process.execPath, args: ["server.js"] },
  { name: "worker", color: 35, command: process.execPath, args: ["worker.js"] },
  { name: "web", color: 32, command: "npm", args: ["run", "dev", "--prefix", "web"] }
];

const children = new Map();
let stopping = false;

function prefixLines(name, color, stream, target) {
  let buffered = "";

  stream.on("data", chunk => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop();

    for (const line of lines) {
      target.write(`\x1b[${color}m[${name}]\x1b[0m ${line}\n`);
    }
  });

  stream.on("end", () => {
    if (buffered) target.write(`\x1b[${color}m[${name}]\x1b[0m ${buffered}\n`);
  });
}

// Each child leads its own process group (detached), so the terminal's
// Ctrl+C reaches it only through here: exactly one signal per service,
// including grandchildren such as Vite under npm.
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already exited.
  }
}

function stopAll(signal) {
  if (stopping) {
    // Second Ctrl+C: force everything down.
    for (const child of children.values()) signalGroup(child, "SIGKILL");
    process.exit(1);
  }

  stopping = true;
  for (const child of children.values()) signalGroup(child, signal);
}

for (const service of SERVICES) {
  const child = spawn(service.command, service.args, {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });

  children.set(service.name, child);
  prefixLines(service.name, service.color, child.stdout, process.stdout);
  prefixLines(service.name, service.color, child.stderr, process.stderr);

  child.on("exit", (code, signal) => {
    children.delete(service.name);
    console.log(`\x1b[${service.color}m[${service.name}]\x1b[0m exited (${signal || code})`);

    if (children.size === 0) process.exit(stopping ? 0 : 1);
  });
}

process.on("SIGINT", () => stopAll("SIGINT"));
process.on("SIGTERM", () => stopAll("SIGTERM"));
process.on("exit", () => {
  for (const child of children.values()) signalGroup(child, "SIGKILL");
});
