const functions = new Set(["SUM", "COUNT", "AVG", "MIN", "MAX", "ROUND", "COALESCE", "DATE_FORMAT",
  "YEAR", "MONTH", "DATE", "CAST", "DECIMAL", "IN", "NOT", "AND", "OR"]);
const forbidden = new Set(["SELECT", "FROM", "UNION", "INTERSECT", "EXCEPT", "INTO", "PROCEDURE",
  "JOIN", "FOR", "LOCK", "WITH", "TABLE", "VALUES"]);
const trailingClauses = new Set(["WHERE", "GROUP", "HAVING", "ORDER", "LIMIT"]);
const token = /\s+|'(?:[^'\r\n]|'')*'|`[A-Za-z_][A-Za-z0-9_.]*`|[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|[(),.*+\-\/<>=!%]/gyu;

export function validateSql(sql) {
  if (typeof sql !== "string" || sql.length > 4000) throw new Error("SQL length or type is invalid");
  const statement = sql.trim().replace(/;$/u, "");
  if (/[;\\#]|--|\/\*/u.test(statement)) throw new Error("Only one SQL statement without comments is allowed");

  const words = [];
  token.lastIndex = 0;
  while (token.lastIndex < statement.length) {
    const match = token.exec(statement);
    if (!match) throw new Error("Unsupported SQL token");
    if (!/^\s/u.test(match[0])) words.push(match[0].toUpperCase());
  }
  const from = words.indexOf("FROM");
  if (words[0] !== "SELECT" || from < 2 || !["SALES_DATA", "`SALES_DATA`"].includes(words[from + 1])
    || words[from + 2] && !trailingClauses.has(words[from + 2])) {
    throw new Error("SELECT must read only the scoped sales_data relation");
  }
  for (const [index, word] of words.entries()) {
    if (index !== 0 && index !== from && forbidden.has(word)) throw new Error("Unsupported SQL clause");
    if (/^[A-Z_`]/u.test(word) && words[index + 1] === "("
      && !functions.has(word) && word !== "WHERE" && word !== "HAVING" && word !== "BY" && word !== "SELECT") {
      throw new Error("Unsupported function");
    }
  }
  return statement;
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
