import { createHash } from "node:crypto";

/**
 * Deterministic JSON: object keys sorted, no whitespace, undefined dropped.
 * Two semantically equal argument objects always produce the same bytes,
 * whatever order the model emitted the keys in.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalize).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Read a dotted path ("customer.id", "items.0.sku") from an object. */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Normalise a value so that cosmetic differences an LLM introduces between
 * attempts (case, surrounding whitespace, "40" vs 40) do not change identity.
 */
export function normalize(value: unknown): unknown {
  if (typeof value === "string") {
    const t = value.trim().replace(/\s+/g, " ").toLowerCase();
    if (t !== "" && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return t;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalize(v);
    return out;
  }
  return value;
}
