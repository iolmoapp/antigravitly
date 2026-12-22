/**
 * Minimal, zero-dependency JSONC parser and comment-preserving surgical editor.
 * Supports `//` line comments, `/* ... * /` block comments, and trailing commas so
 * OpenCode `.jsonc` and `.json` files can be updated without losing formatting or comments.
 */

export function stripJsoncComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Strip trailing commas before } or ] outside strings.
  let result = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") {
        continue;
      }
    }
    result += ch;
  }

  return result;
}

export function parseJsonc(input: string): unknown {
  const trimmed = input.trim();
  if (!trimmed) return {};
  return JSON.parse(stripJsoncComments(input));
}

interface PropertySpan {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  commaAfter: number | null;
}

interface ObjectSpan {
  openBrace: number;
  closeBrace: number;
  properties: PropertySpan[];
}

function skipWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function readStringEnd(text: string, quotePos: number): number {
  let i = quotePos + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === '"') return i + 1;
    i++;
  }
  throw new Error("Unterminated JSON string");
}

function readValueEnd(text: string, start: number): number {
  const i = skipWsAndComments(text, start);
  const ch = text[i];
  if (ch === '"') return readStringEnd(text, i);
  if (ch === "{" || ch === "[") {
    const close = ch === "{" ? "}" : "]";
    let depth = 0;
    let cursor = i;
    while (cursor < text.length) {
      cursor = skipWsAndComments(text, cursor);
      if (cursor >= text.length) break;
      const c = text[cursor];
      if (c === '"') {
        cursor = readStringEnd(text, cursor);
        continue;
      }
      if (c === ch) {
        depth++;
      } else if (c === close) {
        depth--;
        if (depth === 0) return cursor + 1;
      }
      cursor++;
    }
    throw new Error(`Unterminated JSON ${ch}${close}`);
  }
  let cursor = i;
  while (cursor < text.length && !/[\s,}\]/]/.test(text[cursor])) {
    cursor++;
  }
  return cursor;
}

function scanObject(text: string, openBrace: number): ObjectSpan {
  const properties: PropertySpan[] = [];
  let cursor = skipWsAndComments(text, openBrace + 1);

  while (cursor < text.length && text[cursor] !== "}") {
    if (text[cursor] !== '"') {
      throw new Error(`Expected property key at offset ${cursor}`);
    }
    const keyStart = cursor;
    const keyEnd = readStringEnd(text, keyStart);
    const key: string = JSON.parse(text.slice(keyStart, keyEnd));

    cursor = skipWsAndComments(text, keyEnd);
    if (text[cursor] !== ":") {
      throw new Error(`Expected ':' after key ${key}`);
    }
    const valueStart = skipWsAndComments(text, cursor + 1);
    const valueEnd = readValueEnd(text, valueStart);

    const afterValue = skipWsAndComments(text, valueEnd);
    let commaAfter: number | null = null;
    if (text[afterValue] === ",") {
      commaAfter = afterValue;
      cursor = skipWsAndComments(text, afterValue + 1);
    } else {
      cursor = afterValue;
    }

    properties.push({ key, keyStart, valueStart, valueEnd, commaAfter });
  }

  if (text[cursor] !== "}") {
    throw new Error("Unterminated JSON object");
  }

  return { openBrace, closeBrace: cursor, properties };
}

function detectIndent(text: string): string {
  const match = /\n([ \t]+)"/.exec(text);
  return match ? match[1] : "  ";
}

function indentBlock(jsonValue: string, indentUnit: string, level: number): string {
  const prefix = indentUnit.repeat(level);
  const lines = jsonValue.split("\n");
  return lines
    .map((line, index) => (index === 0 ? line : `${prefix}${line}`))
    .join("\n");
}

function findObjectAtPath(text: string, path: readonly string[]): ObjectSpan | null {
  const rootStart = skipWsAndComments(text, 0);
  if (text[rootStart] !== "{") return null;
  let current = scanObject(text, rootStart);

  for (const segment of path) {
    const prop = current.properties.find((p) => p.key === segment);
    if (!prop) return null;
    const valStart = skipWsAndComments(text, prop.valueStart);
    if (text[valStart] !== "{") return null;
    current = scanObject(text, valStart);
  }
  return current;
}

/**
 * Sets a property at `path` inside a JSONC document while preserving all unrelated
 * keys, comments, and formatting. Creates intermediate objects if missing.
 */
export function setJsoncPath(text: string, path: readonly string[], value: unknown): string {
  if (path.length === 0) {
    return JSON.stringify(value, null, 2) + "\n";
  }

  const source = text.trim() ? text : "{}\n";
  const indentUnit = detectIndent(source);

  // Ensure every parent object exists.
  let working = source;
  for (let depth = 0; depth < path.length - 1; depth++) {
    const parentPath = path.slice(0, depth + 1);
    if (!findObjectAtPath(working, parentPath)) {
      working = setJsoncPath(working, parentPath, {});
    }
  }

  const parentPath = path.slice(0, -1);
  const targetKey = path[path.length - 1];
  const parentObj = findObjectAtPath(working, parentPath);
  if (!parentObj) {
    throw new Error(`Could not locate JSON object at path ${parentPath.join(".")}`);
  }

  const level = path.length;
  const formattedValue = indentBlock(JSON.stringify(value, null, 2), indentUnit, level);
  const existing = parentObj.properties.find((p) => p.key === targetKey);

  if (existing) {
    return working.slice(0, existing.valueStart) + formattedValue + working.slice(existing.valueEnd);
  }

  const entryIndent = indentUnit.repeat(level);
  const closeIndent = indentUnit.repeat(level - 1);
  const serializedEntry = `${entryIndent}${JSON.stringify(targetKey)}: ${formattedValue}`;

  if (parentObj.properties.length === 0) {
    const before = working.slice(0, parentObj.openBrace + 1);
    const after = working.slice(parentObj.closeBrace);
    return `${before}\n${serializedEntry}\n${closeIndent}${after}`;
  }

  const lastProp = parentObj.properties[parentObj.properties.length - 1];
  if (lastProp.commaAfter !== null) {
    const insertAt = lastProp.commaAfter + 1;
    return `${working.slice(0, insertAt)}\n${serializedEntry}${working.slice(insertAt)}`;
  }

  return `${working.slice(0, lastProp.valueEnd)},\n${serializedEntry}${working.slice(lastProp.valueEnd)}`;
}

/**
 * Removes a property at `path` from a JSONC document while preserving comments and formatting.
 * Returns `{ content, removed }`.
 */
export function removeJsoncPath(
  text: string,
  path: readonly string[],
): { content: string; removed: boolean } {
  if (!text.trim() || path.length === 0) return { content: text, removed: false };

  const parentPath = path.slice(0, -1);
  const targetKey = path[path.length - 1];
  const parentObj = findObjectAtPath(text, parentPath);
  if (!parentObj) return { content: text, removed: false };

  const idx = parentObj.properties.findIndex((p) => p.key === targetKey);
  if (idx < 0) return { content: text, removed: false };

  const prop = parentObj.properties[idx];
  const isLast = idx === parentObj.properties.length - 1;

  // Determine exact span to cut, including leading line indentation and trailing comma/newline.
  let cutStart = prop.keyStart;
  while (cutStart > parentObj.openBrace + 1 && (text[cutStart - 1] === " " || text[cutStart - 1] === "\t")) {
    cutStart--;
  }
  if (cutStart > parentObj.openBrace + 1 && text[cutStart - 1] === "\n") {
    cutStart--;
    if (cutStart > parentObj.openBrace + 1 && text[cutStart - 1] === "\r") cutStart--;
  }

  let cutEnd = prop.commaAfter !== null ? prop.commaAfter + 1 : prop.valueEnd;

  let nextText = text.slice(0, cutStart) + text.slice(cutEnd);

  // If we removed the last property and the previous property now has a trailing comma before `}`,
  // strip that comma so strict JSON parsers remain 100% valid.
  if (isLast && idx > 0) {
    const prevProp = parentObj.properties[idx - 1];
    if (prevProp.commaAfter !== null && prevProp.commaAfter < cutStart) {
      nextText =
        nextText.slice(0, prevProp.commaAfter) + nextText.slice(prevProp.commaAfter + 1);
    }
  }

  return { content: nextText, removed: true };
}
