import { open, constants } from "node:fs/promises";
import { join } from "node:path";

const CONFIG_BYTES = 4096;
const RESPONSE_BYTES = 4 * 1024 * 1024;

export async function readBridgeURL(directory) {
  if (!directory) return null;
  let file;
  try {
    file = await open(join(directory, "bridge.json"), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }

  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > CONFIG_BYTES) throw new Error("Invalid bridge config");
    const buffer = Buffer.alloc(CONFIG_BYTES + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > CONFIG_BYTES) throw new Error("Invalid bridge config");
    const { bridge_url: address } = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    if (typeof address !== "string") throw new Error("Invalid bridge URL");
    const url = new URL(address);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new Error("Invalid bridge URL");
    }
    return url.origin;
  } finally {
    await file.close();
  }
}

async function request(origin, path, signal, accept) {
  const response = await fetch(new URL(path, origin), {
    signal, redirect: "error", headers: { accept },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Bridge request failed");
  }
  return response.body;
}

export async function snapshot(origin, path, signal, { timeout = 4000, maxBytes = RESPONSE_BYTES, reviver } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const body = await request(origin, path, signal ? AbortSignal.any([signal, deadline]) : deadline, "application/json");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("Bridge response too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"), reviver);
}

export async function follow(origin, path, signal, take) {
  const silence = new AbortController();
  let timer;
  function resetTimer() {
    clearTimeout(timer);
    timer = setTimeout(() => silence.abort(), 20_000);
  }
  resetTimer();
  try {
    const body = await request(origin, path, AbortSignal.any([signal, silence.signal]), "text/event-stream");
    const decoder = new TextDecoder();
    let remainder = "";
    let data = [];
    let size = 0;
    function line(text) {
      if (text === "") {
        if (data.length) {
          let event;
          try { event = JSON.parse(data.join("\n")); } catch { /* Ignore malformed frames. */ }
          if (event) take(event);
        }
        data = [];
        size = 0;
      } else if (text === "data" || text.startsWith("data:")) {
        const value = text.slice(5).replace(/^ /, "");
        size += Buffer.byteLength(value) + 1;
        if (size > RESPONSE_BYTES) throw new Error("Bridge event too large");
        data.push(value);
      }
    }

    // Preserve a trailing CR so a CRLF split across two chunks stays one line break.
    for await (const chunk of body) {
      resetTimer();
      const text = remainder + decoder.decode(chunk, { stream: true });
      const lines = text.split(/\r\n|\n|\r(?!\n|$)/);
      remainder = lines.pop();
      if (Buffer.byteLength(remainder) > RESPONSE_BYTES) throw new Error("Bridge line too large");
      for (const value of lines) {
        if (Buffer.byteLength(value) > RESPONSE_BYTES) throw new Error("Bridge line too large");
        line(value);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
