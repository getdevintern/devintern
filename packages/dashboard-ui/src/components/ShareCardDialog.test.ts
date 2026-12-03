import { expect, test } from "bun:test";

import { canShareImages, readWorkingHours } from "@/components/ShareCardDialog";
import { DEFAULT_WORKING_HOURS } from "@/lib/share-card";

function storage(value: string | null, throws = false): Storage {
  return {
    getItem: () => {
      if (throws) throw new Error("blocked");
      return value;
    },
  } as unknown as Storage;
}

test("saved working hours are restored", () => {
  expect(readWorkingHours(storage('{"startHour":8,"endHour":17}'))).toEqual({
    ...DEFAULT_WORKING_HOURS,
    startHour: 8,
    endHour: 17,
  });
});

test("missing, invalid, or blocked storage falls back to the default", () => {
  expect(readWorkingHours(undefined)).toEqual(DEFAULT_WORKING_HOURS);
  expect(readWorkingHours(storage(null))).toEqual(DEFAULT_WORKING_HOURS);
  expect(readWorkingHours(storage('{"startHour":18,"endHour":9}'))).toEqual(DEFAULT_WORKING_HOURS);
  expect(readWorkingHours(storage("not json"))).toEqual(DEFAULT_WORKING_HOURS);
  expect(readWorkingHours(storage(null, true))).toEqual(DEFAULT_WORKING_HOURS);
});

test("image sharing is offered only where the share sheet accepts files", () => {
  expect(canShareImages(undefined)).toBe(false);
  expect(canShareImages({} as Navigator)).toBe(false);
  expect(canShareImages({ canShare: () => true } as unknown as Navigator)).toBe(true);
  expect(canShareImages({ canShare: () => false } as unknown as Navigator)).toBe(false);
  const throwing = {
    canShare: () => {
      throw new Error("boom");
    },
  } as unknown as Navigator;
  expect(canShareImages(throwing)).toBe(false);
});
