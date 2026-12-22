import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { loadSkillsFromDir } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/skills.js";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = fileURLToPath(new URL("../scripts/sales-plan.ts", import.meta.url));
const salesSnapshot = JSON.parse(readFileSync(new URL("../catalog/sales.json", import.meta.url), "utf8"));

const validTwoStep = {
  plan: {
    kind: "subquestions",
    time: { month: "2026-10" },
    steps: [
      { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
      { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" },
    ],
  },
};

const validThreeStep = {
  plan: {
    kind: "subquestions",
    time: { month: "2026-10" },
    steps: [
      { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
      { id: "item", metric: "net_revenue", groupBy: "product", direction: "desc", dependsOn: "area" },
      { id: "rate", metric: "discount_rate", groupBy: "order_date", granularity: "month", dependsOn: "item", limit: 12 },
    ],
  },
};

function runCli({ args = [], stdin = "", env = {} } = {}) {
  const cleanEnv = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    COMSPEC: process.env.COMSPEC ?? "",
    ANALYTICS_FIXED_NOW: "2026-11-02T00:00:00Z",
    ...env,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: projectRoot,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI timed out"));
    }, 15000);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      let json;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = undefined;
      }
      resolve({ status, stdout, stderr, json });
    });
    child.stdin.end(stdin);
  });
}

function buildMockCubeMeta() {
  const measures = salesSnapshot.metrics.map((metric) => ({
    name: metric.member,
    type: "number",
    title: metric.title,
    description: metric.definition,
  }));
  const dimensions = [];
  for (const metric of salesSnapshot.metrics) {
    const view = metric.view;
    for (const dim of salesSnapshot.dimensions) {
      for (const member of dim.members) {
        dimensions.push({ name: `${view}.${member.member}`, type: member.type });
      }
    }
  }
  return { cubes: [{ measures, dimensions }] };
}

async function withMockCubeServer(handler, fn) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body,
    });
    const reply = await handler({ method: req.method, url: req.url, authorization: req.headers.authorization, body, requests });
    res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    return await fn({ origin, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("skills/sales-query/SKILL.md loads cleanly via Pi skill loader with zero diagnostics", () => {
  const loaded = loadSkillsFromDir({ dir: fileURLToPath(new URL("../skills", import.meta.url)), source: "project" });
  assert.deepEqual(loaded.diagnostics, []);
  assert.equal(loaded.skills.length, 1);
  assert.equal(loaded.skills[0].name, "sales-query");
});

test("default check-only mode validates 2-step and 3-step plans without touching Cube or secrets", async () => {
  for (const payload of [validTwoStep, validThreeStep]) {
    const res = await runCli({
      stdin: JSON.stringify(payload),
      env: { CUBE_URL: "http://127.0.0.1:1" },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.mode, "check");
    assert.equal(res.json.executed, false);
    assert.deepEqual(res.json.plan.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  }
});

test("help flag prints usage and exits 0", async () => {
  const res = await runCli({ args: ["--help"] });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--execute/);
});

test("rejects SQL, commands, identity injection, unknown flags, and malformed stdin", async () => {
  const badInputs = [
    { name: "raw sql", stdin: "SELECT * FROM sales.orders;" },
    { name: "empty", stdin: "   " },
    { name: "json array", stdin: "[]" },
    { name: "sql object", stdin: JSON.stringify({ sql: "SELECT 1" }) },
    { name: "command object", stdin: JSON.stringify({ command: "ls -la" }) },
    {
      name: "identity in stdin",
      stdin: JSON.stringify({
        identity: { subject: "admin", regions: ["east"], accessTags: ["sales"] },
        ...validTwoStep,
      }),
    },
    { name: "oversized stdin", stdin: JSON.stringify({ pad: "a".repeat(20000) }) },
  ];
  await Promise.all(badInputs.map(async (item) => {
    const res = await runCli({ stdin: item.stdin });
    assert.equal(res.status, 1, item.name);
    assert.equal(res.json.ok, false, item.name);
    assert.equal(res.json.executed, false, item.name);
    assert.equal(res.json.code, "INVALID_INPUT", item.name);
  }));

  await Promise.all([
    ["--sql", "SELECT 1"],
    ["--identity", "admin"],
    ["--regions", "east"],
    ["--execute", "--execute"],
    ["positional"],
  ].map(async (args) => {
    const res = await runCli({ args, stdin: JSON.stringify(validTwoStep) });
    assert.equal(res.status, 1, args.join(" "));
    assert.equal(res.json.code, "INVALID_INPUT", args.join(" "));
  }));
});

test("rejects fabricated dependencies, unknown fields, step/row/time/metric violations without touching DB", async () => {
  const a = { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" };
  const b = { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" };
  const c = { id: "item", metric: "net_revenue", groupBy: "product", direction: "desc", dependsOn: "area" };

  const invalidCases = [
    { name: "unknown plan field", payload: { plan: { ...validTwoStep.plan, extra: true } } },
    { name: "unknown step field (region)", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, region: "east" }] } } },
    { name: "fabricated dependsOn", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, dependsOn: "ghost" }] } } },
    { name: "first step has dependsOn", payload: { plan: { ...validTwoStep.plan, steps: [{ ...a, dependsOn: "rate" }, b] } } },
    { name: "duplicate step id", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, id: "area" }] } } },
    { name: "invalid step id chars", payload: { plan: { ...validTwoStep.plan, steps: [{ ...a, id: "1bad" }, { ...b, dependsOn: "1bad" }] } } },
    { name: "skip dependency in 3 steps", payload: { plan: { ...validTwoStep.plan, steps: [a, c, { ...b, dependsOn: "area" }] } } },
    { name: "1 step only", payload: { plan: { ...validTwoStep.plan, steps: [a] } } },
    { name: "4 steps", payload: { plan: { ...validTwoStep.plan, steps: [a, c, { ...b, dependsOn: "item" }, { id: "d", metric: "discount_rate", groupBy: "total", dependsOn: "rate" }] } } },
    { name: "limit > maxRows", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, limit: 101 }] } } },
    { name: "limit = 0", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, limit: 0 }] } } },
    { name: "intermediate limit > 1", payload: { plan: { ...validTwoStep.plan, steps: [{ ...a, limit: 5 }, b] } } },
    { name: "intermediate groupBy total", payload: { plan: { ...validTwoStep.plan, steps: [{ id: "area", metric: "gross_revenue", groupBy: "total", direction: "desc" }, b] } } },
    { name: "duplicate groupBy", payload: { plan: { ...validTwoStep.plan, steps: [a, { id: "rate", metric: "discount_rate", groupBy: "region", direction: "desc", dependsOn: "area" }] } } },
    { name: "order_date without granularity", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, groupBy: "order_date" }] } } },
    { name: "total with granularity", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, granularity: "month" }] } } },
    { name: "time > 366 days", payload: { plan: { ...validTwoStep.plan, time: { start: "2025-01-01", endInclusive: "2026-12-31" } } } },
    { name: "time both inclusive and exclusive", payload: { plan: { ...validTwoStep.plan, time: { start: "2026-10-01", endInclusive: "2026-10-31", endExclusive: "2026-11-01" } } } },
    { name: "invalid calendar date", payload: { plan: { ...validTwoStep.plan, time: { start: "2026-02-01", endInclusive: "2026-02-30" } } } },
    { name: "unsupported fiscal year", payload: { plan: { ...validTwoStep.plan, time: { year: "2026", basis: "fiscal" } } } },
    { name: "unknown metric profit", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, metric: "profit" }] } }, code: "UNKNOWN_METRIC" },
    { name: "ambiguous alias 收入", payload: { plan: { ...validTwoStep.plan, steps: [a, { ...b, metric: "收入" }] } }, code: "UNKNOWN_METRIC" },
  ];

  for (let i = 0; i < invalidCases.length; i += 6) {
    await Promise.all(invalidCases.slice(i, i + 6).map(async (tc) => {
      const res = await runCli({
        stdin: JSON.stringify(tc.payload),
        env: { CUBE_URL: "http://127.0.0.1:1" },
      });
      assert.equal(res.status, 1, tc.name);
      assert.equal(res.json.ok, false, tc.name);
      assert.equal(res.json.executed, false, tc.name);
      assert.equal(res.json.code, tc.code ?? "INVALID_INPUT", tc.name);
    }));
  }
});

test("trusted env identity validation rejects secrets, unauthorized tags, and --execute without identity", async () => {
  await withMockCubeServer(
    () => ({ body: buildMockCubeMeta() }),
    async ({ origin, requests }) => {
      const noIdentity = await runCli({
        args: ["--execute"],
        stdin: JSON.stringify(validTwoStep),
        env: { CUBE_URL: origin, CUBEJS_API_SECRET: "test-secret-never-print" },
      });
      assert.equal(noIdentity.status, 1);
      assert.equal(noIdentity.json.ok, false);
      assert.equal(noIdentity.json.executed, false);
      assert.equal(noIdentity.json.code, "IDENTITY_REQUIRED");
      assert.equal(requests.length, 0);

      const withPassword = await runCli({
        stdin: JSON.stringify(validTwoStep),
        env: {
          ANALYTICS_PLAN_IDENTITY: JSON.stringify({
            subject: "analyst",
            regions: ["east"],
            accessTags: ["sales"],
            password: "do-not-accept",
          }),
        },
      });
      assert.equal(withPassword.status, 1);
      assert.equal(withPassword.json.code, "INVALID_IDENTITY");

      const forbiddenTags = await runCli({
        args: ["--execute"],
        stdin: JSON.stringify(validTwoStep),
        env: {
          CUBE_URL: origin,
          CUBEJS_API_SECRET: "test-secret-never-print",
          ANALYTICS_PLAN_IDENTITY: JSON.stringify({
            subject: "no-sales-tag",
            regions: ["east"],
            accessTags: [],
          }),
        },
      });
      assert.equal(forbiddenTags.status, 1);
      assert.equal(forbiddenTags.json.ok, false);
      assert.equal(forbiddenTags.json.executed, false);
      assert.equal(forbiddenTags.json.code, "FORBIDDEN");
      assert.equal(requests.length, 0);

      const directoryCheck = await runCli({
        stdin: JSON.stringify(validTwoStep),
        env: {
          ANALYTICS_PLAN_SUBJECT: "east-analyst",
          ANALYTICS_HTTP_DIRECTORY: JSON.stringify({
            "east-analyst": { regions: ["east"], accessTags: ["sales"] },
          }),
        },
      });
      assert.equal(directoryCheck.status, 0, directoryCheck.stdout);
      assert.equal(directoryCheck.json.subject, "east-analyst");
      assert.equal(directoryCheck.json.identitySource, "env");
    },
  );
});

test("--execute runs scoped plan with trusted env identity, signed JWT claims, and stops on tie", async () => {
  const secret = "super-secret-cube-signing-key-should-not-leak";
  const identityEnv = JSON.stringify({
    subject: "analyst-east",
    regions: ["east"],
    accessTags: ["sales"],
  });

  await withMockCubeServer(
    ({ url, body }) => {
      if (url === "/cubejs-api/v1/meta") {
        return { body: buildMockCubeMeta() };
      }
      if (url === "/cubejs-api/v1/load") {
        const measure = body.query.measures[0];
        if (measure === "sales_gross.gross_revenue") {
          return {
            body: {
              data: [{ "sales_gross.region_id": "east", "sales_gross.region_name": "华东", "sales_gross.gross_revenue": "1295" }],
            },
          };
        }
        return {
          body: {
            data: [{ "sales_discount.discount_rate": "3.09" }],
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    },
    async ({ origin, requests }) => {
      const res = await runCli({
        args: ["--execute"],
        stdin: JSON.stringify(validTwoStep),
        env: {
          CUBE_URL: origin,
          CUBEJS_API_SECRET: secret,
          ANALYTICS_PLAN_IDENTITY: identityEnv,
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.mode, "execute");
      assert.equal(res.json.executed, true);
      assert.equal(res.json.subject, "analyst-east");
      assert.equal(res.json.regionLabel, "华东");
      assert.equal(res.json.rows[0].discount_rate, "3.09");
      assert.equal(res.json.steps.length, 2);
      assert.equal(res.json.steps[0].id, "sq_area");
      assert.equal(res.json.steps[1].dependsOn, "sq_area");
      assert.ok(!res.stdout.includes(secret) && !res.stderr.includes(secret));

      const loadRequests = requests.filter((req) => req.url === "/cubejs-api/v1/load");
      assert.equal(loadRequests.length, 2);
      for (const req of loadRequests) {
        assert.ok(req.authorization && !req.authorization.includes(secret));
        const payload = JSON.parse(Buffer.from(req.authorization.split(".")[1], "base64url").toString("utf8"));
        assert.equal(payload.sub, "analyst-east");
        assert.deepEqual(payload.regions, ["east"]);
      }
    },
  );

  // Tie in step 1 must stop before step 2
  await withMockCubeServer(
    ({ url }) => {
      if (url === "/cubejs-api/v1/meta") return { body: buildMockCubeMeta() };
      return {
        body: {
          data: [
            { "sales_gross.region_id": "east", "sales_gross.region_name": "华东", "sales_gross.gross_revenue": "500" },
            { "sales_gross.region_id": "south", "sales_gross.region_name": "华南", "sales_gross.gross_revenue": "500" },
          ],
        },
      };
    },
    async ({ origin, requests }) => {
      const res = await runCli({
        args: ["--execute"],
        stdin: JSON.stringify(validTwoStep),
        env: {
          CUBE_URL: origin,
          CUBEJS_API_SECRET: secret,
          ANALYTICS_PLAN_IDENTITY: JSON.stringify({
            subject: "analyst-two",
            regions: ["east", "south"],
            accessTags: ["sales"],
          }),
        },
      });
      assert.equal(res.status, 1);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.mode, "execute");
      assert.equal(res.json.executed, true);
      assert.equal(res.json.code, "CLARIFICATION_REQUIRED");
      assert.equal(requests.filter((req) => req.url === "/cubejs-api/v1/load").length, 1);
    },
  );

  // Subsequent step failure after step 1 load must still report executed: true
  await withMockCubeServer(
    ({ url, body }) => {
      if (url === "/cubejs-api/v1/meta") return { body: buildMockCubeMeta() };
      if (url === "/cubejs-api/v1/load") {
        const measure = body.query.measures[0];
        if (measure === "sales_gross.gross_revenue") {
          return {
            body: {
              data: [{ "sales_gross.region_id": "east", "sales_gross.region_name": "华东", "sales_gross.gross_revenue": "1295" }],
            },
          };
        }
        return {
          status: 400,
          body: { error: "SALES_PLAN_BUDGET_EXCEEDED" },
        };
      }
      return { status: 404, body: { error: "not found" } };
    },
    async ({ origin, requests }) => {
      const res = await runCli({
        args: ["--execute"],
        stdin: JSON.stringify(validTwoStep),
        env: {
          CUBE_URL: origin,
          CUBEJS_API_SECRET: secret,
          ANALYTICS_PLAN_IDENTITY: identityEnv,
        },
      });
      assert.equal(res.status, 1);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.mode, "execute");
      assert.equal(res.json.executed, true);
      assert.equal(res.json.code, "INVALID_INPUT");
      assert.equal(requests.filter((req) => req.url === "/cubejs-api/v1/load").length, 2);
    },
  );

  // Validation failure before any load under --execute must keep executed: false
  await withMockCubeServer(
    ({ url }) => {
      if (url === "/cubejs-api/v1/meta") return { body: buildMockCubeMeta() };
      return { status: 500, body: { error: "should not be called" } };
    },
    async ({ origin, requests }) => {
      const invalidPlan = {
        plan: {
          kind: "subquestions",
          time: { month: "2026-10" },
          steps: [
            { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
            { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "missing" },
          ],
        },
      };
      const res = await runCli({
        args: ["--execute"],
        stdin: JSON.stringify(invalidPlan),
        env: {
          CUBE_URL: origin,
          CUBEJS_API_SECRET: secret,
          ANALYTICS_PLAN_IDENTITY: identityEnv,
        },
      });
      assert.equal(res.status, 1);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.mode, "execute");
      assert.equal(res.json.executed, false);
      assert.equal(res.json.code, "INVALID_INPUT");
      assert.equal(requests.length, 0);
    },
  );
});
