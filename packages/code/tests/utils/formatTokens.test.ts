import { describe, expect, test } from "vitest";
import { formatTokens } from "../../src/utils/formatTokens.js";

/**
 * 界面上那颗 token 读数：与 CC 同一口径（一位小数、去掉 `.0`、满一千升一档，
 * 单位小写 `k`）。边界挑在「四舍五入后正好换档」的两侧 —— 那里最容易写成
 * `1000k` 这种四种实现都犯过的错。
 */
describe("formatTokens", () => {
  test("一千以下原样，不加千分位", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
  });

  test("满一千换成小写 k，一位小数、去掉 .0", () => {
    expect(formatTokens(1000)).toBe("1k");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(200_000)).toBe("200k");
    expect(formatTokens(999_499)).toBe("999.5k");
  });

  test("四舍五入后满一千就升一档，不写 1000k", () => {
    expect(formatTokens(999_950)).toBe("1M");
    expect(formatTokens(999_999_999)).toBe("1B");
  });

  test("M / B 档同样去掉 .0", () => {
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_234_567)).toBe("1.2M");
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatTokens(1_000_000_000)).toBe("1B");
  });

  test("非有限值不写 NaN", () => {
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("0");
  });
});
