/**
 * Small parsers for dashboard API responses (zod would add noticeably to the
 * browser bundle).
 *
 * The dashboard may talk to an older or newer worker, so parsing is lenient:
 * unknown fields pass through, a bad optional field is dropped, a bad required
 * field takes its fallback, and a list drops only the rows it cannot use. Only
 * a field wrapped in {@link must} (a row's identity) can reject its object.
 */

/** Turns an untrusted value into `T`. */
export type Parser<T> = (value: unknown) => T;

/** One parser per field of `T`, so a field added to the type needs a parser. */
export type Shape<T> = { [K in keyof Required<T>]: Parser<T[K]> };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const str: Parser<string | undefined> = (value) =>
  typeof value === "string" ? value : undefined;

export const num: Parser<number | undefined> = (value) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const bool: Parser<boolean | undefined> = (value) =>
  typeof value === "boolean" ? value : undefined;

/**
 * A string enum, left open: a newer worker may send a member this build does
 * not know, and views show it as it came.
 */
export function tag<T extends string>(): Parser<T | undefined> {
  return (value) => (typeof value === "string" ? (value as T) : undefined);
}

/** `parse`, or `fallback()` when it yields nothing. */
export function or<T>(parse: Parser<T | undefined>, fallback: () => NoInfer<T>): Parser<T> {
  return (value) => parse(value) ?? fallback();
}

export const text = or(str, () => "");
export const count = or(num, () => 0);
export const flag = or(bool, () => false);

export function nullable<T>(parse: Parser<T | undefined>): Parser<T | null> {
  return (value) => parse(value) ?? null;
}

class Unusable extends Error {}

/** Marks a field its object is useless without; {@link object} rejects the object. */
export function must<T>(parse: Parser<T | undefined>): Parser<T> {
  return (value) => {
    const parsed = parse(value);
    if (parsed === undefined) throw new Unusable();
    return parsed;
  };
}

/** An object with the given fields, or undefined when `value` cannot be one. */
export function object<T extends object>(shape: Shape<T>): Parser<T | undefined> {
  const fields = Object.entries<Parser<unknown>>(shape);
  return (value) => {
    if (!isRecord(value)) return undefined;
    const out: Record<string, unknown> = { ...value };
    try {
      for (const [key, parse] of fields) {
        const parsed = parse(value[key]);
        if (parsed === undefined) delete out[key];
        else out[key] = parsed;
      }
    } catch (cause) {
      if (cause instanceof Unusable) return undefined;
      throw cause;
    }
    // Every field of `T` was produced by its parser in `shape`.
    return out as T;
  };
}

/** A nested object that is always present: missing or non-object parses as `{}`. */
export function section<T extends object>(shape: Shape<T>): Parser<T> {
  const parse = object(shape);
  // A section's shape has no `must` fields, so `{}` always parses.
  return (value) => parse(value) ?? (parse({}) as T);
}

/** The usable rows of an array, or undefined when `value` is not an array. */
export function optionalList<T>(row: Parser<T | undefined>): Parser<T[] | undefined> {
  return (value) =>
    Array.isArray(value)
      ? value.flatMap((item: unknown) => {
          const parsed = row(item);
          return parsed === undefined ? [] : [parsed];
        })
      : undefined;
}

/** The usable rows of an array; empty when `value` is not an array. */
export function list<T>(row: Parser<T | undefined>): Parser<T[]> {
  return or(optionalList(row), () => []);
}

/** A string-keyed map without its unusable values, or undefined for a non-object. */
export function dict<V>(item: Parser<V | undefined>): Parser<Record<string, V> | undefined> {
  return (value) => {
    if (!isRecord(value)) return undefined;
    const out: Record<string, V> = {};
    for (const [key, raw] of Object.entries(value)) {
      const parsed = item(raw);
      if (parsed !== undefined) out[key] = parsed;
    }
    return out;
  };
}

/** Message of the error thrown for a response body with no usable shape at all. */
export const UNEXPECTED_RESPONSE = "unexpected response from the server";

/** A whole response body: like `parse`, but throws when the body is unusable. */
export function response<T>(parse: Parser<T | undefined>): Parser<T> {
  return (value) => {
    const parsed = parse(value);
    if (parsed === undefined) throw new Error(UNEXPECTED_RESPONSE);
    return parsed;
  };
}

/** The `error` of a `{ error }` failure body, when it has one. */
export function errorOf(body: unknown): string | undefined {
  return isRecord(body) ? str(body.error) : undefined;
}
