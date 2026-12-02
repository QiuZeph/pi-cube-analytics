import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

const localPort = Number(process.env.CUBE_POLICY_PORT ?? 4401);
assert.ok(Number.isInteger(localPort) && localPort >= 1024 && localPort <= 65535);
const secret = process.env.CUBEJS_API_SECRET;
assert.ok(secret, "需要 Cube 测试实例的签名密钥");
const base = "http://127.0.0.1:" + localPort + "/cubejs-api/v1";
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

function call(path, role, region, query) {
  const jwt = encode({ alg: "HS256", typ: "JWT" }) + "." + encode({
    testReader: role === "reader", testAuditor: role === "auditor", testRegion: region,
    exp: Math.floor(Date.now() / 1000) + 60,
  });
  const authorization = jwt + "." + createHmac("sha256", secret).update(jwt).digest("base64url");
  return fetch(base + path, {
    method: query ? "POST" : "GET",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: query ? JSON.stringify({ query }) : undefined,
    signal: AbortSignal.timeout(10000),
  });
}

const secretMember = "policy_rows.sensitive_code";
const regionMember = "policy_rows.region";
const query = { measures: ["policy_rows.row_count"], dimensions: [regionMember] };
for (const region of ["east", "south"]) {
  const response = await call("/load", "reader", region, query);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.data.map(row => [row[regionMember], Number(row["policy_rows.row_count"])]), [[region, 1]], JSON.stringify(body.query));
}
const meta = await call("/meta", "reader", "east");
assert.equal(meta.status, 200);
const { cubes } = await meta.json();
const members = cubes.find(({ name }) => name === "policy_rows")?.dimensions.map(({ name }) => name);
assert.ok(members?.includes(regionMember));
assert.ok(!members.includes(secretMember));
const limited = await call("/load", "reader", "east", { ...query, dimensions: [regionMember, secretMember] });
if (limited.status === 200) {
  assert.deepEqual((await limited.json()).data, [], "普通角色不得读取任何敏感列数据");
} else {
  assert.match((await limited.json()).error, /hidden member.*policy_rows\.sensitive_code/iu);
}
const authorized = await call("/load", "auditor", "east", { ...query, dimensions: [regionMember, secretMember] });
assert.equal(authorized.status, 200);
assert.deepEqual((await authorized.json()).data.map(row => [row[regionMember], row[secretMember]]), [["east", "fictional-east"]]);
console.log("Cube access_policy 通过：东南区域隔离，普通角色看不到敏感列，审计角色仅看到授权区域。");
