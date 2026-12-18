import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

const VERSION = 1;
const MAX_BYTES = 128 * 1024;
const MAX_TEXT = 512;
export const MAX_ROSTER = 60;
const ID_PREFIX = "openai-codex:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CORE = ["mode", "roster", "lastSwitch"];
const ENVELOPE = ["version", "revision", ...CORE];
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class StateError extends Error {
  constructor(kind) {
    super({ INVALID: "Invalid Codex auto-switch state", UNSAFE: "Unsafe Codex auto-switch state storage",
      CONFLICT: "Codex auto-switch state revision changed", IO: "Cannot access Codex auto-switch state" }[kind]);
    this.code = `CODEX_AUTO_STATE_${kind}`;
  }
}
const fail = (kind) => { throw new StateError(kind); };
const clean = () => ({ version: VERSION, revision: null, mode: "off", roster: [], lastSwitch: null });
const revisionValid = (revision) => typeof revision === "string" && revision.length === 36 && UUID.test(revision);
const textValid = (text) => typeof text === "string" && text.length <= MAX_TEXT && text.trim().length > 0 && !CONTROL.test(text);
const exactKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function validateCore(next) {
  const { mode, roster, lastSwitch } = next;
  if ((mode !== "off" && mode !== "on" && mode !== "paused") || !Array.isArray(roster) || roster.length > MAX_ROSTER) fail("INVALID");
  const ids = new Set();
  const tags = new Set();
  const entries = [];
  for (const entry of roster) {
    if (!exactKeys(entry, ["id", "tag", "plan"])) fail("INVALID");
    const { id, tag, plan } = entry;
    if (!textValid(id) || !id.startsWith(ID_PREFIX)) fail("INVALID");
    // IDs must be named snapshot identifiers from the host, never its fallback
    // using the account's raw ID. Reject canonical UUID aliases as a backstop.
    const alias = id.slice(ID_PREFIX.length);
    if (!alias.trim() || /[/\\]/.test(alias) || alias === "." || alias === ".." || UUID.test(alias)
      || typeof tag !== "string" || tag.length !== 64 || !/^[0-9a-f]{64}$/.test(tag)
      || (plan !== "plus" && plan !== "prolite") || ids.has(id) || tags.has(tag)) fail("INVALID");
    entries.push({ id, tag, plan });
    ids.add(id);
    tags.add(tag);
  }
  // A paused roster may become incomplete after a safe removal; only an active
  // roster must satisfy the switching prerequisites.
  if (mode === "on" && (entries.length < 2 || !entries.some(({ plan }) => plan === "plus"))) fail("INVALID");
  // Version 1 receipts written before authentication recovery have no reason.
  if (lastSwitch !== null) {
    const legacy = exactKeys(lastSwitch, ["from", "to", "at"]);
    if (!legacy && (!exactKeys(lastSwitch, ["from", "to", "at", "reason"])
        || !["auth", "exhausted"].includes(lastSwitch.reason))) fail("INVALID");
    if (!textValid(lastSwitch.from) || !textValid(lastSwitch.to)
        || !Number.isSafeInteger(lastSwitch.at) || lastSwitch.at < 0 || lastSwitch.at > 8_640_000_000_000_000) fail("INVALID");
  }
  return { mode, roster: entries, lastSwitch: lastSwitch && { ...lastSwitch } };
}

function access(operation) {
  try { return operation(); } catch (error) {
    if (error instanceof StateError) throw error;
    // OS/JSON errors can contain local paths or excerpts from the state file.
    fail("IO");
  }
}

function statIfPresent(path) {
  try { return lstatSync(path); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

function checkFile(stat) {
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600
      || (typeof process.getuid === "function" && stat.uid !== process.getuid()) || stat.size > MAX_BYTES) fail("UNSAFE");
}

/** Local single-host state. A synchronous revision check and publish never yield to another host callback. */
export function createCodexAutoStore(path) {
  const file = resolve(path);
  const directory = dirname(file);

  function checkDirectory() {
    const stat = statIfPresent(directory);
    if (!stat) return false;
    if (!stat.isDirectory() || (stat.mode & 0o022) !== 0) fail("UNSAFE");
    return true;
  }

  function readStored() {
    if (!checkDirectory()) return clean();
    const initial = statIfPresent(file);
    if (!initial) return clean();
    checkFile(initial);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      checkFile(stat);
      if (initial.dev !== stat.dev || initial.ino !== stat.ino) fail("UNSAFE");
      // Bound allocation and reading even if an external writer grows the file.
      const data = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < data.length) {
        const count = readSync(fd, data, length, data.length - length);
        if (count === 0) break;
        length += count;
      }
      if (length > MAX_BYTES) fail("UNSAFE");
      let next;
      try { next = JSON.parse(utf8.decode(data.subarray(0, length))); } catch { fail("INVALID"); }
      if (!exactKeys(next, ENVELOPE) || next.version !== VERSION || !revisionValid(next.revision)) fail("INVALID");
      return { version: VERSION, revision: next.revision, ...validateCore(next) };
    } finally { closeSync(fd); }
  }

  return {
    read: () => access(readStored),
    write(expected, next) {
      return access(() => {
        const revision = expected?.revision;
        if (revision !== null && !revisionValid(revision)) fail("INVALID");
        if (!exactKeys(next, CORE) && (!exactKeys(next, ENVELOPE) || next.version !== VERSION
            || (next.revision !== null && !revisionValid(next.revision)))) fail("INVALID");
        const stored = { version: VERSION, revision: randomUUID(), ...validateCore(next) };
        const bytes = `${JSON.stringify(stored)}\n`;
        if (Buffer.byteLength(bytes) > MAX_BYTES) fail("INVALID");
        if (readStored().revision !== revision) fail("CONFLICT");

        if (!checkDirectory()) mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (!checkDirectory()) fail("UNSAFE");
        const temp = `${file}.${randomUUID()}.tmp`;
        const fd = openSync(temp, "wx", 0o600);
        let published = false;
        try {
          try {
            fchmodSync(fd, 0o600);
            writeFileSync(fd, bytes);
            fsyncSync(fd);
          } finally { closeSync(fd); }
          if (readStored().revision !== revision) fail("CONFLICT");
          renameSync(temp, file);
          published = true;
          return stored;
        } finally {
          if (!published) try { unlinkSync(temp); } catch {}
        }
      });
    },
  };
}
