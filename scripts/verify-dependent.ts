// Read-only integration check against the synthetic sales fixture.
import assert from "node:assert/strict";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { buildCatalog } from "../src/infrastructure/cube/catalog.ts";

const identity = {subject:"synthetic-plan-check",accessTags:["sales"],regions:["east","north","south"]};
const reader = createLocalCubeClient(identity);
const catalog = buildCatalog(config, await createLocalCubeClient().meta());
const adapter = createCubeAnalytics(catalog, (q, options) => reader.load(q,{...options,fresh:true}));
const app = createAnalytics({catalog:adapter.catalog, accessTags:["sales"],identity,now:()=>new Date(),data:adapter});
const time = {month:"2026-10"};
app.beginTurn("2026年10月销售额最高区域的折扣率");
const result = await app.runPlan({kind:"subquestions",time,steps:[
  {id:"area",metric:"gross_revenue",groupBy:"region",direction:"desc"},
  {id:"rate",metric:"discount_rate",groupBy:"total",dependsOn:"area"}
]});
if (process.env.CHECK_REJECTION === "1") {
  assert.equal(result.kind,"error");
  assert.match(result.message,/扫描量/);
  console.log("preflight blocked before result");
} else {
  if(result.kind!=="result") throw Error(result.message);
  console.log(result.state.region, result.rows);
  assert.equal(result.state.region,"east");
  assert.equal(Number(result.rows[0].discount_rate),3.09);
  app.beginTurn("2026年10月销售额最高区域中净收入最高商品的月度折扣率");
  const chain=await app.runPlan({kind:"subquestions",time,steps:[
    {id:"area",metric:"gross_revenue",groupBy:"region",direction:"desc"},
    {id:"product",metric:"net_revenue",groupBy:"product",direction:"desc",dependsOn:"area"},
    {id:"rate",metric:"discount_rate",groupBy:"order_date",granularity:"month",dependsOn:"product"}
  ]});
  if (chain.kind!=="result") throw Error(chain.message);
  console.log(chain.state.region,chain.state.productId,chain.rows);
  assert.equal(chain.steps?.length,3);
  assert.equal(chain.state.region,"east");
  assert.equal(chain.state.productId,"p03");
  assert.equal(Number(chain.rows[0].discount_rate),3.85);
  app.beginTurn("2026年10月云杉品牌按品类统计销售额");
  const attr = await app.query({mode:"new",metric:"gross_revenue",brand:"云杉",time,groupBy:["category"]});
  if (attr.kind!=="result") throw Error(attr.message);
  console.log(attr.rows);
  assert.deepEqual(Object.fromEntries(attr.rows.map(row=>[String(row["category.1"]),Number(row.gross_revenue)])),{"输入设备":1080,"配件":420});
}
