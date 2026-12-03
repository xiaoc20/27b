// Deterministic arithmetic for the local 27B.
//
// The router's arithmetic notice tells the model to use a tool, but a tool call
// costs one extra step (~5-8 s at 45-60 tok/s) and a 27B can still misread it.
// When the question is a self-contained expression, compute it here and inject
// the result: exact, instant, and no tool call to get wrong.
//
// The solver only accepts a single coherent expression. A question that spreads
// numbers across clauses ("房价 320 万，首付 30%，贷款多少") returns null, and the
// router keeps its "use a tool" advice instead of guessing at the intent.

/** Chinese multiplication/percent words that are unambiguous operators. */
function normalize(text) {
  let out = String(text ?? '');
  // "乘以" must be replaced before "乘", "加上" before "加".
  out = out.replace(/除以/g, ' / ').replace(/乘以/g, ' * ').replace(/加上/g, ' + ').replace(/减去/g, ' - ');
  out = out.replace(/[×✕]/g, '*').replace(/÷/g, '/').replace(/＋/g, '+').replace(/−/g, '-');
  out = out.replace(/（/g, '(').replace(/）/g, ')').replace(/％/g, '%');
  out = out.replace(/(\d)\s*乘\s*(\d)/g, '$1 * $2');
  out = out.replace(/(\d)\s*加\s*(\d)/g, '$1 + $2');
  out = out.replace(/(\d)\s*减\s*(\d)/g, '$1 - $2');
  out = out.replace(/\bplus\b/gi, '+').replace(/\bminus\b/gi, '-')
    .replace(/\btimes\b/gi, '*').replace(/\bdivided by\b/gi, '/');
  return out;
}

function format(n) {
  if (!Number.isFinite(n)) return '';
  const rounded = Math.round(n * 1e6) / 1e6;
  if (Number.isInteger(rounded)) return rounded.toLocaleString('en-US');
  return String(rounded);
}

// Recursive-descent evaluation of a numeric expression (+, -, *, /, %, ^).
function evaluate(expr) {
  let i = 0;
  const s = expr.replace(/\s+/g, '');
  const peek = () => s[i];
  const parseExpr = () => {
    let value = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = s[i++];
      const rhs = parseTerm();
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  };
  const parseTerm = () => {
    let value = parseUnary();
    for (;;) {
      if (peek() === '*' || peek() === '/') {
        const op = s[i++];
        const rhs = parseUnary();
        value = op === '*' ? value * rhs : value / rhs;
      } else if (peek() === '%') {
        // Postfix percent ("30%") divides by 100; modulo only between numbers.
        const next = s[i + 1];
        if (next === undefined || next === ')' || next === '+' || next === '-' || next === '*' || next === '/') {
          i++;
          value /= 100;
        } else {
          i++;
          value = value % parseUnary();
        }
      } else {
        return value;
      }
    }
  };
  const parseUnary = () => {
    if (peek() === '-') { i++; return -parseUnary(); }
    if (peek() === '+') { i++; return parseUnary(); }
    return parsePower();
  };
  const parsePower = () => {
    const base = parseAtom();
    if (peek() === '^') { i++; return base ** parseUnary(); }
    return base;
  };
  const parseAtom = () => {
    if (peek() === '(') {
      i++;
      const value = parseExpr();
      if (peek() !== ')') throw new Error('unbalanced');
      i++;
      return value;
    }
    const start = i;
    while (i < s.length && /[\d.]/.test(s[i])) i++;
    const raw = s.slice(start, i);
    if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) throw new Error('bad number');
    return Number(raw);
  };
  const value = parseExpr();
  if (i !== s.length) throw new Error('trailing input');
  if (!Number.isFinite(value)) throw new Error('not finite');
  return value;
}

/**
 * Solve one self-contained arithmetic question.
 * @returns {{expression:string, value:number, text:string}|null}
 */
export function solve(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  // A date is not a subtraction: "2024-01-01" must never evaluate to 2022.
  if (/(?:19|20)\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/.test(raw)) return null;
  // "2-3 天" is a range, not 2 minus 3.
  if (/\d\s*[-~–—]\s*\d\s*(?:天|日|岁|个|次|人|分钟|小时|周|月|年|块|元)/.test(raw)) return null;

  // "17 的 15% 是多少" / "320 的 30% 等于多少"
  const ofPercent = /(\d[\d,]*(?:\.\d+)?)\s*(?:的|的\s*)\s*(\d+(?:\.\d+)?)\s*%/.exec(raw);
  if (ofPercent) {
    const base = Number(ofPercent[1].replace(/,/g, ''));
    const pct = Number(ofPercent[2]);
    const value = (base * pct) / 100;
    if (Number.isFinite(value)) {
      return { expression: `${base} × ${pct}%`, value, text: `${format(value)}（= ${base} × ${pct}%）` };
    }
  }

  const normalized = normalize(raw);
  // Runs include spaces: an expression is usually written "1280 / 8", not "1280/8".
  const runs = normalized.match(/[\d.,()+\-*/%^\s]+/g) ?? [];
  for (const run of runs) {
    let trimmed = run.replace(/,/g, '').replace(/\s+/g, ' ').trim()
      .replace(/^[\s+\-*/^]+/, '');
    // A trailing "%" is part of the expression ("30%"), not punctuation.
    if (!trimmed.endsWith('%')) trimmed = trimmed.replace(/[\s+\-*/^%]+$/, '');
    trimmed = trimmed.replace(/\.$/, '');
    if (trimmed.length > 60) continue;
    if (!/[+\-*/^]/.test(trimmed) && !/\d\s*%/.test(run)) continue;
    const numbers = trimmed.match(/\d+(?:\.\d+)?/g) ?? [];
    if (numbers.length < 2) continue;
    let value;
    try {
      value = evaluate(trimmed);
    } catch {
      continue;
    }
    return { expression: trimmed, value, text: `${trimmed} = ${format(value)}` };
  }
  return null;
}

export { evaluate, format };
