import test from "node:test";
import assert from "node:assert/strict";
import guard from "../cube/cost-guard.cjs";
import {buildRuntimeReport} from "../scripts/monitoring/runtime.mjs";

test("large aggregate: preflight uses original parameters; no SQL execution on rejection",async()=>{
  const plan = {query_block:{nested_loop:[
    {table:{access_type:"ALL",rows_examined_per_scan:100,rows_produced_per_join:25}},
    {table:{access_type:"ref",rows_examined_per_scan:20}}]}};
  assert.deepEqual(guard.estimate(plan),{estimatedRows:600,fullScans:1});
  assert.throws(()=>guard.estimate({query_block:{table:{}}}));
  const logs=[], calls=[];
  class Driver {
    withConnection(fn){return fn({execute:async (sql,args)=>{calls.push([sql,args]);return [{EXPLAIN:JSON.stringify(plan)}]}})}
    async setTimeZone(){}
  }
  const sql="SELECT SUM(amount) FROM orders WHERE region=? LIMIT 1", params=["private"];
  const driver=n=>new (guard.guardedDriver(Driver,n,s=>logs.push(s)))();
  await assert.rejects(driver(599).query(sql,params),/BUDGET/);
  assert.deepEqual(calls,[["EXPLAIN FORMAT=JSON "+sql,params]]);
  await driver(600).query(sql,params);
  assert.deepEqual(calls.at(-1),[sql,params]);
  assert.ok(logs.every(s=>!s.includes("private")&&!s.includes("orders")));
});
test("distinguish repaired query from successful multi-step plan",()=>{
  const report=buildRuntimeReport([{traceId:"one",timestamp:"2026-01-01",durationMs:20,tools:[
    {toolName:"cube_query",status:"error",errorCode:"INVALID_INPUT"},
    {toolName:"cube_query",status:"result"},{toolName:"cube_query",status:"result"}]}],
    {since:"2025-12-01",until:"2026-02-01",maxP95Ms:500,minSuccessRate:0.5,maxCorrectionAttempts:0});
  assert.equal(report.alerts[0].code,"PARAMETER_RETRY_LIMIT");
  assert.equal(report.correctionAttempts,1);assert.equal(report.correctedTurns,1);
});
