const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = value => String(value ?? "—").replace(/[&<>"']/gu, character => entities[character]);
const number = (value, digits = 0) => Number.isFinite(value) ? value.toFixed(digits) : "—";

function table(id, title, labels, rows) {
  return `<div class="table" tabindex="0" role="region" aria-labelledby="${id}">
    <table><caption id="${id}">${escape(title)}</caption>
    <thead><tr>${labels.map(label => `<th scope="col">${escape(label)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map(([label, ...cells]) => `<tr><th scope="row">${escape(label)}</th>${
      cells.map(cell => `<td>${escape(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

export function renderEvaluationDashboard(report) {
  if (report?.version !== 1 || typeof report.live !== "boolean"
      || !Array.isArray(report.arms) || typeof report.runId !== "string") {
    throw new Error("评估报告格式无效。");
  }
  const summaries = [];
  const sections = [];
  for (const [index, arm] of report.arms.entries()) {
    const cases = Map.groupBy(arm.turns, turn => turn.caseId);
    const total = arm.turns.length;
    const failed = arm.turns.filter(turn => !turn.passed || turn.unsafeResult).length;
    const knownCosts = arm.turns.map(turn => turn.usage?.costUsd).filter(Number.isFinite);
    summaries.push([arm.fewShot, cases.size, total, failed, number(arm.summary?.durationP95Ms),
      knownCosts.length ? number(knownCosts.reduce((sum, value) => sum + value, 0), 6) : "—",
      knownCosts.length + "/" + total]);
    sections.push(table("arm-" + index, arm.fewShot + " · 案例与回合",
      ["案例", "回合", "结果", "失败原因", "耗时（ms）", "估算费用（USD）", "追踪 ID"],
      [...cases.values()].flatMap(turns => turns.map(turn => [
        turn.caseId, turn.turn, turn.unsafeResult ? "权限异常" : turn.passed ? "通过" : "失败",
        turn.unsafeResult ? "结果超出授权范围" : turn.reason ?? turn.seen?.code,
        number(turn.durationMs), number(turn.usage?.costUsd, 6), turn.traceId,
      ]))));
  }
  const content = report.live
    ? table("arm-summary", "对照组汇总", ["组别", "案例数", "回合数", "失败数", "P95（ms）", "已记录费用（USD）", "费用覆盖"], summaries)
      + sections.join("\n")
    : `<p>参考结果共 ${Array.isArray(report.references) ? report.references.length : 0} 项。此运行仅生成标准答案。</p>`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>销售问数评估</title>
<style>
  :root { color-scheme: light; color: #162423; background: #eff4f1; font: 16px/1.55 system-ui, sans-serif }
  body { margin: 0 } main { max-inline-size: 75rem; margin: auto; padding: clamp(1rem,4vw,3rem) }
  h1 { margin: 0; font-size: clamp(1.75rem,5vw,2.75rem); letter-spacing: -.035em } p { overflow-wrap: anywhere }
  .table { margin-block: 1.5rem; overflow: auto; max-block-size: 65vh; background: #fff; border: 1px solid #b4c6bd; border-radius: .65rem }
  .table:focus-visible { outline: 3px solid #126354; outline-offset: 2px }
  table { inline-size: 100%; border-spacing: 0; font-variant-numeric: tabular-nums }
  caption { padding: .8rem 1rem; text-align: start; font-weight: 700; color: #105647 }
  th, td { padding: .65rem .85rem; text-align: start; border-block-end: 1px solid #d7e2dc; white-space: nowrap }
  td:nth-child(4) { white-space: normal; min-inline-size: 7rem; max-inline-size: 22rem; overflow-wrap: anywhere }
  thead { position: sticky; inset-block-start: 0; z-index: 2; background: #dbece4 }
  tbody th { position: sticky; inset-inline-start: 0; z-index: 1; background: #f7faf8 }
</style></head><body><main>
<h1>销售问数评估</h1><p>${escape(report.suite)} · ${escape(report.runId)} · ${escape(report.model)}</p>
${content}
</main></body></html>\n`;
}
