import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import mysql from "mysql2/promise";

const tables = [
  ["public.customers","customer_id customer_name"], ["public.orders","order_id customer_id order_date quantity unit_price discount_amount"],
  ["sales.regions","region_id region_name"], ["sales.products","product_id product_name"],
  ["sales.orders","order_id region_id order_date"], ["sales.order_items","item_id order_id product_id quantity unit_price discount_amount"],
].map(([table, fields]) => ({table, fields:fields.split(" ")}));
const statements = tables.map(({table,fields}) => {
  const projection = fields.map(c => c === "order_date" ? "to_char(order_date AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US')" : c+"::text");
  return "SELECT coalesce(json_agg(json_build_array("+projection.join(",")+") ORDER BY "+fields[0]+"),'[]') FROM "+table;
});
const rows = execFileSync("docker", ["exec","-i",process.env.PG_SOURCE_CONTAINER ?? "pi-cube-analytics-postgres-1","psql","-XqAt","-U","analytics_admin","-d","analytics","-v","ON_ERROR_STOP=1"],
  {input:"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"+statements.join(";")+";COMMIT;",encoding:"utf8",maxBuffer:128*1024*1024})
  .trim().split(/\r?\n/).map(line=>JSON.parse(line));
const db = await mysql.createConnection({host:"127.0.0.1",port:Number(process.env.MYSQL_PORT??33317),user:"root",password:process.env.MYSQL_ADMIN_PASSWORD,serverPublicKey:execFileSync("docker",["exec","pi-cube-analytics-mysql-1","cat","/var/lib/mysql/public_key.pem"]),dateStrings:true});
try {
  await db.beginTransaction();
  for(const [i,{table,fields}] of tables.entries()) {
    const name=table.split(".").map(x=>db.escapeId(x)).join(".");
    const [count]=await db.query("SELECT count(*) AS n FROM "+name);
    if (!count[0].n && rows[i].length) await db.query("INSERT INTO "+name+" ("+fields.map(x=>db.escapeId(x)).join(",")+") VALUES ?",[rows[i]]);
    const [actual]=await db.query("SELECT "+fields.map(x=>x==="order_date" ? "DATE_FORMAT(order_date,'%Y-%m-%d %H:%i:%s.%f') AS order_date" : db.escapeId(x)).join(",")+" FROM "+name);
    const normalized = records => records.map(row=>JSON.stringify(row)).sort();
    assert.deepEqual(normalized(actual.map(row=>fields.map(k=>String(row[k])))),normalized(rows[i]),table+" 内容不一致");
    console.log(table,actual.length);
  }
  await db.commit();
} catch(error) { await db.rollback(); throw error; } finally {await db.end();}
