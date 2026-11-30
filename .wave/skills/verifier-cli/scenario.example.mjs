// 一次探针：先超上限（应整份拒绝），再压到上限（应通过），最后收尾。
// 复制到临时目录后改 steps 即可，不需要动这个文件。
const finding = (extra) => ({
  file: "src/x.ts",
  summary: "s",
  failure_scenario: "f",
  ...extra,
});

export const steps = [
  {
    tool: "ReportFindings",
    args: {
      findings: Array.from({ length: 33 }, () =>
        finding({ short_summary: "s" }),
      ),
    },
  }, // -> expected at most 32 items but provided 33
  {
    tool: "ReportFindings",
    args: {
      findings: Array.from({ length: 32 }, () =>
        finding({ short_summary: "s".repeat(60) }),
      ),
    },
  }, // -> success:true
  { text: "PROBE-DONE" },
];
