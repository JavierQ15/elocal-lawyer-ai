import { describe, expect, it } from "vitest";
import { extractJsonObject, parseJsonObject, stripJsonFences } from "../../src/metadata/parse";

describe("metadata JSON parsing", () => {
  it("strips fenced json payload", () => {
    const raw = "```json\n{\"topics\":[\"proteccion social\"]}\n```";
    expect(stripJsonFences(raw)).toBe("{\"topics\":[\"proteccion social\"]}");
  });

  it("extracts balanced JSON object even with leading text", () => {
    const raw = "respuesta:\n{\"a\":1,\"b\":{\"c\":2}} trailing";
    expect(extractJsonObject(raw)).toBe("{\"a\":1,\"b\":{\"c\":2}}");
  });

  it("handles braces inside string literals", () => {
    const raw = "{\"note\":\"usa {literal}\",\"topics\":[\"proteccion social\"]}";
    expect(parseJsonObject<{ note: string }>(raw).note).toBe("usa {literal}");
  });

  it("throws a descriptive error when object is missing", () => {
    expect(() => extractJsonObject("sin json aqui")).toThrow("No JSON object found");
  });
});
