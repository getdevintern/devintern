import { describe, expect, test } from "bun:test";
import {
  parseComments,
  parseProjects,
  parseTags,
  parseWiqlIds,
  parseWorkItemBatch,
  parseWorkItemDetail,
  parseWorkItemTypeStates,
  parseWorkItemTypes,
} from "./src/clients/azure-devops-responses.ts";

describe("Azure DevOps work item parsing", () => {
  test("null or missing fields and relations read as empty", () => {
    expect(parseWorkItemDetail({ id: 7 })).toEqual({ id: 7, fields: {}, relations: [] });
    expect(parseWorkItemDetail({ id: 7, fields: null, relations: null })).toEqual({
      id: 7,
      fields: {},
      relations: [],
    });
  });

  test("a malformed relation or attribute does not discard the others", () => {
    expect(
      parseWorkItemDetail({
        id: 7,
        fields: { "System.Title": "Login", "System.Description": null },
        relations: [
          null,
          { rel: "Hyperlink", url: "https://example.com", attributes: "broken" },
          { rel: "AttachedFile", url: "https://example.com/a", attributes: { name: "a.png" } },
        ],
      }),
    ).toEqual({
      id: 7,
      fields: { "System.Title": "Login", "System.Description": null },
      relations: [
        { rel: "Hyperlink", url: "https://example.com", attributes: undefined },
        { rel: "AttachedFile", url: "https://example.com/a", attributes: { name: "a.png" } },
      ],
    });
  });

  test("a work item without a numeric id is rejected", () => {
    expect(() => parseWorkItemDetail({ fields: {} })).toThrow(
      "Azure DevOps API returned a work item without an id",
    );
  });

  test("batch results skip omitted and malformed entries", () => {
    expect(
      parseWorkItemBatch({
        value: [null, { id: "x" }, { id: 2, fields: null }, { id: 3, fields: { a: 1 } }],
      }),
    ).toEqual([
      { id: 2, fields: {} },
      { id: 3, fields: { a: 1 } },
    ]);
    expect(parseWorkItemBatch({})).toEqual([]);
  });

  test("WIQL ids skip malformed matches", () => {
    expect(parseWiqlIds({ workItems: [{ id: 1 }, null, {}, { id: 4 }] })).toEqual([1, 4]);
  });
});

describe("Azure DevOps list parsing", () => {
  test("comments fall back per field", () => {
    expect(
      parseComments({
        comments: [null, { id: 1, text: null, createdBy: null, createdDate: "2026-01-01" }],
      }),
    ).toEqual([
      {
        id: 1,
        text: "",
        createdBy: undefined,
        createdDate: "2026-01-01",
        modifiedDate: undefined,
      },
    ]);
  });

  test("projects and types keep elements with a malformed field", () => {
    expect(parseProjects({ value: [{ id: "p1", name: null }, 3] })).toEqual([
      { id: "p1", name: "" },
    ]);
    expect(
      parseWorkItemTypes({
        value: [
          { name: "Bug", description: null },
          { name: "Task" },
          { name: "Epic", description: 3 },
        ],
      }),
    ).toStrictEqual([
      { name: "Bug", description: null },
      { name: "Task" },
      { name: "Epic", description: undefined },
    ]);
  });

  test("tags and states skip unusable entries", () => {
    expect(parseTags({ value: [null, { id: null, name: "api" }] })).toEqual([
      { id: undefined, name: "api" },
    ]);
    expect(
      parseWorkItemTypeStates({
        value: [{ name: "New" }, { name: "Done", category: "Completed" }],
      }),
    ).toEqual([{ name: "Done", category: "Completed" }]);
  });
});
