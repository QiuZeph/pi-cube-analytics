import test from "node:test";
import assert from "node:assert/strict";
import config from "../config/catalog.sales.zh-CN.json" with {type:"json"};
import {createAnalytics} from "../src/application/analytics.ts";
import {buildQueryPlan} from "../src/infrastructure/cube/query-plan.ts";

const a={id:"area",metric:"gross_revenue",groupBy:"region",direction:"desc"};
const b={id:"rate",metric:"discount_rate",groupBy:"total",dependsOn:"area"};
const plan={kind:"subquestions",time:{month:"2026-10"},steps:[a,b]};
const best={"region.id":"east",gross_revenue:"123.00"};
const product={id:"item",metric:"net_revenue",groupBy:"product",direction:"desc"};
function setup(first=[best],onRead=()=>{}){
  const identity={subject:"test",accessTags:["sales"],regions:["east","south"]};
  const catalog={...config,version:"local",metrics:config.metrics.map(m=>({...m,title:m.aliases[0],definition:m.id}))};
  const calls=[],receipts=[];
  const app=createAnalytics({catalog,accessTags:["sales"],identity,now:()=>new Date("2026-11-02"),onQuery:q=>receipts.push(q),
    data:{execute:async state=>{
      calls.push(state);onRead(identity);
      const rows=state.groupBy.includes("region")?first:state.groupBy.includes("product")?[{"product.id":"p01",net_revenue:"79"}]:[{discount_rate:"2"}];
      return {rows,columns:[],truncated:false};
    }}});
  app.beginTurn("十月销售额最高区域的折扣率");
  return {app,calls,receipts,catalog};
}
test("cross-metric dependency keeps scope and step audit",async()=>{
  const {app,calls,receipts}=setup();
  const result=await app.runPlan(plan);
  assert.equal(result.kind,"result",result.message);
  assert.equal(result.state.region,"east");
  assert.equal(result.steps[1].dependsOn,"sq_area");
  assert.equal(app.needsMetricClarification(),false);
  assert.deepEqual(receipts.map(x=>x.step),["sq_area","sq_rate"]);
  assert.deepEqual(calls[1].time,calls[0].time);
  assert.equal(calls[1].metric,"discount_rate");
});
test("region then product then monthly rate inherits both keys",async()=>{
  const {app,calls}=setup();
  app.beginTurn("销售额最高区域净收入最高商品的月度折扣率");
  const out=await app.runPlan({...plan,steps:[a,{...product,dependsOn:a.id},{...b,dependsOn:product.id,groupBy:"order_date",granularity:"month"}]});
  assert.equal(out.kind,"result",out.message);
  assert.equal(calls[2].region,"east");
  assert.equal(calls[2].productId,"p01");
  assert.equal(calls[2].granularity,"month");
});
test("invalid references, cycles, unsupported dimensions and fabricated scope fail before executing",async()=>{
  for(const steps of [[a,{...b,dependsOn:"wrong"}],[a,{...b,id:a.id}],[{...a,dependsOn:b.id},b],[a,{...b,region:"east"}],[a,{...b,groupBy:"invalid"}],[a,b,a,b]]){
    const {app,calls}=setup();
    assert.equal((await app.runPlan({...plan,steps})).kind,"error");
    assert.equal(calls.length,0);
  }
});
test("tie, empty result, revoked access, cancellation and out-of-scope rows cannot feed later steps",async()=>{
  const ctrl=new AbortController();
  for(const [rows,hook,reason] of [[[best,{...best,"region.id":"south"}],undefined,"CLARIFICATION_REQUIRED"],[[],undefined,"NO_REGION_RESULT"],
    [[best],identity=>identity.accessTags.length=0,"FORBIDDEN"],[[best],identity=>identity.regions.length=0,"FORBIDDEN"],
    [[{...best,"region.id":"north"}],undefined,"FORBIDDEN"],[[best],()=>ctrl.abort(),"cancelled"]]){
    const {app,calls}=setup(rows,hook);
    const out=await app.runPlan(plan,ctrl.signal);
    assert.equal(out.code??out.kind,reason); assert.equal(calls.length,1);
  }
});
test("brand and category catalog filters survive followup, clearing and reject unknown names",async()=>{
  const {app,catalog}=setup();
  app.beginTurn("云杉品牌在输入设备品类的销售额");
  assert.equal((await app.search("云杉","brand","gross_revenue")).candidates[0].id,"云杉");
  const out=await app.query({mode:"new",metric:a.metric,brand:"云杉",category:"输入设备",time:plan.time});
  assert.equal(out.kind,"result",out.message);
  const q=buildQueryPlan(out.state,catalog);
  assert.ok(q.filters.some(x=>x.member==="sales_gross.brand"&&x.values[0]==="云杉"));
  app.beginTurn("去掉品牌条件");
  const next=await app.query({mode:"followup",brand:null});
  assert.equal(next.state.category,"输入设备");
  assert.equal(next.state.brand,undefined);
  app.beginTurn("不存在品牌销售额");
  assert.equal((await app.query({mode:"new",metric:a.metric,brand:"不存在",time:plan.time})).kind,"error");
});

test("ambiguous revenue is not permission to compare gross and net",async()=>{
  const {app,calls}=setup();
  app.beginTurn("十月收入最高地区的收入是多少");
  const out=await app.runPlan({...plan,steps:[a,{...b,metric:"net_revenue"}]});
  assert.equal(out.code,"CLARIFICATION_REQUIRED");
  assert.equal(calls.length,0);
});
test("changed plan time triggers fresh selection and never inherits the previous winning region",async()=>{
  const rows=[best], {app,calls}=setup(rows);
  assert.equal((await app.runPlan(plan)).state.region,"east");
  rows[0]={...best,"region.id":"south"};
  app.beginTurn("十一月销售额最高区域的折扣率");
  const next=await app.runPlan({...plan,time:{month:"2026-11"}});
  assert.equal(next.state.region,"south");
  assert.equal(calls[2].region,undefined);
  assert.equal(calls[3].time.start,"2026-11-01");
});
