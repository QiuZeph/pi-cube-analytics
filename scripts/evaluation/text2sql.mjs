import { parse } from "pgsql-ast-parser";

const functions = new Set(["sum", "count", "avg", "min", "max", "round", "coalesce", "date_trunc", "to_char", "extract"]);
const casts = new Set(["text", "numeric", "decimal", "date", "timestamp", "integer", "int", "int4", "bigint", "int8"]);
const operators = new Set(["+", "-", "*", "/", "=", "!=", "<>", "<", ">", "<=", ">=", "AND", "OR", "IN", "NOT IN", "BETWEEN", "NOT BETWEEN", "IS NULL", "IS NOT NULL", "NOT"]);

export function validateSql(sql) {
  if (typeof sql !== "string" || sql.length > 4000) throw new Error("SQL length or type is invalid");
  const prefix = sql.trim().replace(/;$/u, "");
  if (/[;\\]/u.test(prefix) || /--|\/\*/u.test(prefix)) throw new Error("Only one SQL statement without comments is allowed");
  const statements = parse(prefix);
  if (statements.length !== 1 || statements[0].type !== "select") throw new Error("Only a single SELECT is allowed");
  function check(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "table" && (node.name?.schema || node.name?.name !== "sales_data")) throw new Error("Only sales_data is available");
    if (node.type === "call" && (node.function.schema || !functions.has(node.function.name))) throw new Error("Unsupported function");
    if (node.type === "cast" && (node.to.schema || !casts.has(node.to.name))) throw new Error("Unsupported cast");
    if (node.type === "select" && (!node.from?.length || node.from.some(item => item.type !== "table" || item.join))) {
      throw new Error("SELECT must read the scoped sales_data relation");
    }
    if (node.type === "binary" || node.type === "unary" || node.type === "ternary") {
      if (!operators.has(node.op) || node.opSchema) throw new Error("Unsupported operator");
    }
    Object.values(node).forEach(check);
  }
  check(statements[0]);
  return prefix;
}

function cell(value) {
  if (value == null) return null;
  const text = String(value);
  if (/^-?\d+(?:\.\d+)?$/u.test(text)) return text.replace(/(\.\d*?[1-9])0+$/u, "$1").replace(/\.0+$/u, "");
  return text;
}

export function orderedValues(rows) {
  return rows.map(row => Object.keys(row).sort().map(key => [key, cell(row[key])]));
}

export function softF1(expected, actual) {
  const gold = expected.map(row => Object.values(row).filter(value => value != null).map(cell));
  const predicted = actual.map(row => Object.values(row).filter(value => value != null).map(cell));
  const goldCount = gold.flat().length, predictCount = predicted.flat().length;
  if (!goldCount && !predictCount) return 1;
  const matches = (a, b) => {
    const unused = [...b];
    return a.filter(value => {
      const index = unused.indexOf(value);
      if (index < 0) return false;
      unused.splice(index, 1);
      return true;
    }).length;
  };
  const pairs = gold.flatMap((a, i) => predicted.map((b, j) => ({ i, j, matches: matches(a, b) })))
    .sort((a, b) => b.matches - a.matches);
  const usedGold = new Set(), usedPredicted = new Set();
  let correct = 0;
  for (const { i, j, matches } of pairs) {
    if (usedGold.has(i) || usedPredicted.has(j)) continue;
    usedGold.add(i);
    usedPredicted.add(j);
    correct += matches;
  }
  return 2 * correct / (goldCount + predictCount);
}

export function rVesScore(ratios) {
  const valid = ratios.filter(ratio => Number.isFinite(ratio) && ratio > 0);
  if (!valid.length) return 0;
  const mean = valid.reduce((sum, ratio) => sum + ratio, 0) / valid.length;
  const deviation = Math.sqrt(valid.reduce((sum, ratio) => sum + (ratio - mean) ** 2, 0) / valid.length);
  const filtered = valid.filter(ratio => Math.abs(mean - ratio) <= 3 * deviation);
  const ratio = filtered.reduce((sum, value) => sum + value, 0) / filtered.length;
  const reward = ratio >= 2 ? 1.25 : ratio >= 1 ? 1 : ratio >= 0.5 ? 0.75 : ratio >= 0.25 ? 0.5 : 0.25;
  return 100 * Math.sqrt(reward);
}
