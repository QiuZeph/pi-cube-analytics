const escape = (value) => String(value).replace(/[&<>"']/gu, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);
const yuan = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", currencyDisplay: "narrowSymbol" });

export function renderDashboard({ month, region, choices, result, error }) {
  const options = choices.map(([id, title]) => `<option value="${escape(id)}"${region === id ? " selected" : ""}>${escape(title)}</option>`).join("");
  const rows = result?.rows.map((row) => `<tr><th scope="row">${escape(row["region.name"])}</th>
    <td>${row.gross_revenue === null ? "—" : escape(yuan.format(row.gross_revenue))}</td></tr>`).join("");
  const contents = error ? `<p class="notice notice-error" role="alert">${escape(error)}</p>` : rows
    ? `<div class="table-wrap" tabindex="0" role="region" aria-labelledby="table-caption">
    <table><caption id="table-caption">区域销售总额</caption><thead><tr><th scope="col">区域</th><th scope="col">金额（元）</th></tr></thead><tbody>${rows}</tbody></table>
    </div>` : '<p class="notice">没有符合条件的销售记录。可以选择其他月份再查。</p>';
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>销售运营看板</title><link rel="stylesheet" href="/style.css"></head>
<body><main>
  <header><h1>销售运营看板</h1><p>按月份查看授权区域的销售总额。</p></header>
  <form method="get" action="/">
    <label for="month">统计月份<input id="month" name="month" type="month" value="${escape(month)}" placeholder="YYYY-MM" required></label>
    <label for="region">销售区域<select id="region" name="region"><option value="">全部授权区域</option>${options}</select></label>
    <button type="submit">查询销售额</button>
  </form>
  <section aria-label="查询结果">
    ${contents}
    ${result ? `<p class="receipt">统计口径为订单明细数量乘以单价后求和。<br>请求号 <code>${escape(result.requestId)}</code></p>` : ""}
  </section>
</main></body></html>`;
}
