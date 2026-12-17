/**
 * Zero-eval, cycle-safe spreadsheet formula evaluator supporting A1 cell references,
 * A1:B10 ranges, arithmetic (+ - * / ^), and common Google Sheets / Excel functions:
 * SUM, AVERAGE, AVG, MIN, MAX, COUNT, COUNTA, ROUND, ABS, IF, CONCAT.
 */

export function colIndexToLetters(zeroIdx: number): string {
  let n = zeroIdx + 1;
  let out = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function lettersToColIndex(colStr: string): number {
  let res = 0;
  const upper = colStr.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    res = res * 26 + (upper.charCodeAt(i) - 64);
  }
  return Math.max(0, res - 1);
}

export function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const col = lettersToColIndex(m[1]!);
  const row = Number(m[2]) - 1;
  if (row < 0) return null;
  return { row, col };
}

type FormulaToken =
  | { type: "num"; value: number }
  | { type: "str"; value: string }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "paren"; value: "(" | ")" }
  | { type: "comma" }
  | { type: "colon" };

function tokenizeFormula(expr: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: "paren", value: ch });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i += 1;
      continue;
    }
    if (ch === ":") {
      tokens.push({ type: "colon" });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let s = "";
      i += 1;
      while (i < expr.length && expr[i] !== quote) {
        s += expr[i];
        i += 1;
      }
      i += 1;
      tokens.push({ type: "str", value: s });
      continue;
    }
    const twoChar = expr.slice(i, i + 2);
    if (twoChar === ">=" || twoChar === "<=" || twoChar === "<>" || twoChar === "!=") {
      tokens.push({ type: "op", value: twoChar });
      i += 2;
      continue;
    }
    if ("+-*/^=<>".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(expr[i + 1] ?? ""))) {
      let numStr = "";
      while (i < expr.length && /[\d.]/.test(expr[i]!)) {
        numStr += expr[i];
        i += 1;
      }
      tokens.push({ type: "num", value: Number(numStr) });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = "";
      while (i < expr.length && /[A-Za-z0-9_$]/.test(expr[i]!)) {
        ident += expr[i];
        i += 1;
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }
    throw new Error(`Unexpected character "${ch}"`);
  }
  return tokens;
}

type EvalVal = number | string | boolean;

function toNum(v: EvalVal): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  const trimmed = String(v).trim();
  if (!trimmed) return 0;
  if (trimmed.startsWith("#")) throw new Error(trimmed);
  const n = Number(trimmed);
  if (Number.isNaN(n)) throw new Error(`#VALUE!`);
  return n;
}

export function evaluateSheetCells(
  rawRows: string[][],
  formulas: Record<string, string> = {},
): string[][] {
  const height = rawRows.length;
  const width = rawRows.reduce((max, r) => Math.max(max, r.length), 0);
  const memo = new Map<string, EvalVal>();
  const visiting = new Set<string>();

  const getRawInput = (r: number, c: number): string => {
    const key = `${colIndexToLetters(c)}${r + 1}`;
    if (formulas[key] && formulas[key]!.startsWith("=")) {
      return formulas[key]!;
    }
    return rawRows[r]?.[c] ?? "";
  };

  const resolveCell = (r: number, c: number): EvalVal => {
    if (r < 0 || r >= height || c < 0 || c >= width) return "";
    const key = `${colIndexToLetters(c)}${r + 1}`;
    if (memo.has(key)) return memo.get(key)!;
    const raw = getRawInput(r, c).trim();
    if (!raw.startsWith("=")) {
      if (raw !== "" && !Number.isNaN(Number(raw)) && /^-?\d+(?:\.\d+)?$/.test(raw)) {
        const n = Number(raw);
        memo.set(key, n);
        return n;
      }
      memo.set(key, raw);
      return raw;
    }

    if (visiting.has(key)) {
      return "#CYCLE!";
    }
    visiting.add(key);
    try {
      const val = evaluateFormulaExpression(raw.slice(1), resolveCell);
      memo.set(key, val);
      return val;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "#ERROR!";
      const code = msg.startsWith("#") ? msg : "#ERROR!";
      memo.set(key, code);
      return code;
    } finally {
      visiting.delete(key);
    }
  };

  const out: string[][] = [];
  for (let r = 0; r < height; r += 1) {
    const rowOut: string[] = [];
    for (let c = 0; c < width; c += 1) {
      const val = resolveCell(r, c);
      rowOut.push(
        typeof val === "number"
          ? Number.isInteger(val)
            ? String(val)
            : String(Number(val.toFixed(6)))
          : String(val),
      );
    }
    out.push(rowOut);
  }
  return out;
}

function evaluateFormulaExpression(
  expr: string,
  resolveCell: (r: number, c: number) => EvalVal,
): EvalVal {
  const tokens = tokenizeFormula(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const evalRangeValues = (startRef: string, endRef: string): EvalVal[] => {
    const a = parseCellRef(startRef);
    const b = parseCellRef(endRef);
    if (!a || !b) throw new Error("#REF!");
    const rMin = Math.min(a.row, b.row);
    const rMax = Math.max(a.row, b.row);
    const cMin = Math.min(a.col, b.col);
    const cMax = Math.max(a.col, b.col);
    const vals: EvalVal[] = [];
    for (let r = rMin; r <= rMax; r += 1) {
      for (let c = cMin; c <= cMax; c += 1) {
        vals.push(resolveCell(r, c));
      }
    }
    return vals;
  };

  const parseComparison = (): EvalVal => {
    let left = parseAddSub();
    while (peek()?.type === "op" && ["=", "<>", "!=", "<", ">", "<=", ">="].includes((peek() as { value: string }).value)) {
      const op = (consume() as { value: string }).value;
      const right = parseAddSub();
      if (op === "=") left = left == right;
      else if (op === "<>" || op === "!=") left = left != right;
      else if (op === "<") left = toNum(left) < toNum(right);
      else if (op === ">") left = toNum(left) > toNum(right);
      else if (op === "<=") left = toNum(left) <= toNum(right);
      else if (op === ">=") left = toNum(left) >= toNum(right);
    }
    return left;
  };

  const parseAddSub = (): EvalVal => {
    let left = parseMulDiv();
    while (peek()?.type === "op" && ((peek() as { value: string }).value === "+" || (peek() as { value: string }).value === "-")) {
      const op = (consume() as { value: string }).value;
      const right = parseMulDiv();
      left = op === "+" ? toNum(left) + toNum(right) : toNum(left) - toNum(right);
    }
    return left;
  };

  const parseMulDiv = (): EvalVal => {
    let left = parsePower();
    while (peek()?.type === "op" && ((peek() as { value: string }).value === "*" || (peek() as { value: string }).value === "/")) {
      const op = (consume() as { value: string }).value;
      const right = parsePower();
      if (op === "/") {
        const d = toNum(right);
        if (d === 0) throw new Error("#DIV/0!");
        left = toNum(left) / d;
      } else {
        left = toNum(left) * toNum(right);
      }
    }
    return left;
  };

  const parsePower = (): EvalVal => {
    const base = parseUnary();
    if (peek()?.type === "op" && (peek() as { value: string }).value === "^") {
      consume();
      const exp = parsePower();
      return Math.pow(toNum(base), toNum(exp));
    }
    return base;
  };

  const parseUnary = (): EvalVal => {
    if (peek()?.type === "op" && (peek() as { value: string }).value === "-") {
      consume();
      return -toNum(parseUnary());
    }
    if (peek()?.type === "op" && (peek() as { value: string }).value === "+") {
      consume();
      return toNum(parseUnary());
    }
    return parsePrimary();
  };

  const parseFnArgsFlat = (): EvalVal[] => {
    const flat: EvalVal[] = [];
    while (peek() && !(peek()?.type === "paren" && (peek() as { value: string }).value === ")")) {
      if (
        peek()?.type === "ident" &&
        tokens[pos + 1]?.type === "colon" &&
        tokens[pos + 2]?.type === "ident"
      ) {
        const start = (consume() as { value: string }).value;
        consume();
        const end = (consume() as { value: string }).value;
        flat.push(...evalRangeValues(start, end));
      } else {
        flat.push(parseComparison());
      }
      if (peek()?.type === "comma") consume();
      else break;
    }
    return flat;
  };

  const parsePrimary = (): EvalVal => {
    const tok = peek();
    if (!tok) throw new Error("#SYNTAX!");
    if (tok.type === "num") {
      consume();
      return tok.value;
    }
    if (tok.type === "str") {
      consume();
      return tok.value;
    }
    if (tok.type === "paren" && tok.value === "(") {
      consume();
      const val = parseComparison();
      if (peek()?.type === "paren" && (peek() as { value: string }).value === ")") consume();
      return val;
    }
    if (tok.type === "ident") {
      consume();
      const upper = tok.value.toUpperCase();
      if (upper === "TRUE") return true;
      if (upper === "FALSE") return false;
      if (peek()?.type === "paren" && (peek() as { value: string }).value === "(") {
        consume();
        if (upper === "IF") {
          const cond = Boolean(parseComparison());
          if (peek()?.type === "comma") consume();
          const tVal = parseComparison();
          if (peek()?.type === "comma") consume();
          const fVal = peek() && !(peek()?.type === "paren" && (peek() as { value: string }).value === ")")
            ? parseComparison()
            : "";
          if (peek()?.type === "paren") consume();
          return cond ? tVal : fVal;
        }
        const args = parseFnArgsFlat();
        if (peek()?.type === "paren" && (peek() as { value: string }).value === ")") consume();

        const nums = args.filter((v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)))).map(toNum);
        switch (upper) {
          case "SUM":
            return nums.reduce((a, b) => a + b, 0);
          case "AVERAGE":
          case "AVG":
            return nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
          case "MIN":
            return nums.length > 0 ? Math.min(...nums) : 0;
          case "MAX":
            return nums.length > 0 ? Math.max(...nums) : 0;
          case "COUNT":
            return nums.length;
          case "COUNTA":
            return args.filter((v) => String(v).trim() !== "").length;
          case "ABS":
            return Math.abs(toNum(args[0] ?? 0));
          case "ROUND": {
            const val = toNum(args[0] ?? 0);
            const digits = Math.max(0, Math.min(8, Math.floor(toNum(args[1] ?? 0))));
            const factor = Math.pow(10, digits);
            return Math.round(val * factor) / factor;
          }
          case "CONCAT":
          case "CONCATENATE":
            return args.map((v) => String(v ?? "")).join("");
          default:
            throw new Error("#NAME?");
        }
      }
      const ref = parseCellRef(tok.value);
      if (ref) {
        return resolveCell(ref.row, ref.col);
      }
      throw new Error("#NAME?");
    }
    throw new Error("#ERROR!");
  };

  return parseComparison();
}
