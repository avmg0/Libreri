import { describe, expect, it } from "vitest";
import { allNumbers, texChar, texFamily } from "./texfonts";

describe("TeX's maths fonts", () => {
  it("knows them by name", () => {
    expect(texFamily("ZKKPWI+CMSY10")).toBe("cmsy");
    expect(texFamily("CMSY7")).toBe("cmsy");
    expect(texFamily("ABCDEF+CMEX10")).toBe("cmex");
    expect(texFamily("CMMI12")).toBe("cmmi");
    expect(texFamily("MSBM10")).toBe("msbm");
    expect(texFamily("CMR10")).toBeNull();
    expect(texFamily("LMRoman10-Regular")).toBeNull();
  });

  it("reads characters given as numbers where the font has something else", () => {
    // Fonts that say some characters (LuaLaTeX) and not others.
    expect(texChar("cmsy", "6", false)).toBe("̸");
    expect(texChar("cmsy", "3", false)).toBe("∋");
    expect(texChar("cmsy", "≤", false)).toBe("≤");
    expect(texChar("cmsy", "|", false)).toBe("|");
    expect(texChar("cmsy", "{", false)).toBe("{");
    expect(texChar("cmsy", "×", false)).toBe("×");
    expect(texChar("cmmi", "?", false)).toBe("⋆");
    expect(texChar("cmmi", "`", false)).toBe("ℓ");
    expect(texChar("cmmi", "\u000f", false)).toBe("ϵ");
    expect(texChar("cmmi", "x", false)).toBe("x");
    expect(texChar("msam", "6", false)).toBe("⩽");
    expect(texChar("msbm", "(", false)).toBe("⊊");
    expect(texChar("msbm", "R", false)).toBe("ℝ");
  });

  it("reads a font that says nothing all by number", () => {
    // pdfTeX's ∑ ∏ ∫ ∮ ⋃ ⋂ and big brackets.
    const text = "XYZ I [ \\ \u0010 \u0011 h i n o";
    expect(allNumbers("cmex", text)).toBe(true);
    expect(texChar("cmex", "X", true)).toBe("∑︂");
    expect(texChar("cmex", "[", true)).toBe("⋃︂");
    expect(texChar("cmex", "\u0010", true)?.[0]).toBe("(");
    // A font that says its characters, or gives nothing it cannot have.
    expect(allNumbers("cmex", "∑∏( )")).toBe(false);
    expect(allNumbers("cmsy", "{|}")).toBe(false);
  });
});
