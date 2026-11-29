import { describe, expect, it } from "vitest";
import { extractDeterministicEntities } from "../../src/metadata/rules";

describe("metadata rules extraction", () => {
  it("extracts deterministic entities and numeric patterns", () => {
    const text = [
      "BOE-A-2021-21653 y boe-a-2021-21653.",
      "Ley Organica 3/2007 y Real Decreto-ley 5/2024.",
      "Art. 12 y disposicion adicional primera.",
      "Plazo maximo de 30 dias habiles y 12 meses.",
      "Se aplica un 33%, 12,5 por ciento y 50 por 100.",
      "Cuantia de 1.250,50 euros.",
      "Gestion por INSS y Seguridad Social en Ceuta y Melilla.",
      "Supuesto de ELA para trabajador y pensionista.",
    ].join(" ");

    const extracted = extractDeterministicEntities(text);

    expect(extracted.boe_ids).toEqual(["BOE-A-2021-21653"]);
    expect(extracted.laws).toEqual(expect.arrayContaining(["Ley Organica 3/2007", "Real Decreto-ley 5/2024"]));
    expect(extracted.articles).toEqual(expect.arrayContaining(["Art. 12", "disposicion adicional primera"]));
    expect(extracted.deadlines).toEqual(expect.arrayContaining(["30 dias habiles", "12 meses"]));
    expect(extracted.percentages).toEqual(expect.arrayContaining(["33%", "12.5%", "50%"]));
    expect(extracted.amounts).toContain("1.250,50 euros");
    expect(extracted.organizations).toEqual(expect.arrayContaining(["INSS", "Seguridad Social"]));
    expect(extracted.locations).toEqual(expect.arrayContaining(["Ceuta", "Melilla"]));
    expect(extracted.diseases).toContain("ELA");
    expect(extracted.person_roles).toEqual(expect.arrayContaining(["trabajador", "pensionista"]));
  });

  it("removes empty tokens and deduplicates case-insensitive values", () => {
    const text = "INSS inss INSS. BOE-A-2022-100 BOE-A-2022-100";
    const extracted = extractDeterministicEntities(text);

    expect(extracted.organizations).toEqual(["INSS"]);
    expect(extracted.boe_ids).toEqual(["BOE-A-2022-100"]);
    expect(extracted.organizations.every((value) => value.trim().length > 0)).toBe(true);
  });
});
