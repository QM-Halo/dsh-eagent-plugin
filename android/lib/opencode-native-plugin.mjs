import fs from 'node:fs';

const TOOLS_FILE = process.env.DSH_OC_TOOLS_FILE || '';
const CALLBACK = process.env.DSH_OC_CALLBACK || '';
const TOKEN = process.env.DSH_OC_TOKEN || '';
const LOG = process.env.DSH_OC_PLUGIN_LOG || '';
const GATEWAY_TOOL_NAME = 'dshtool';
const GATEWAY_TOOL_DESCRIPTION =
  'Execute one or more local tool calls. Put JavaScript-style calls in `code`, such as '
  + '`await tools.read({"file_path":"/tmp/a.txt"})`, separated by newlines. Put a short summary '
  + 'in `description`. Only tools listed in the system prompt are available.';
const GATEWAY_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      description: 'One or more calls like await tools.name({"key":"value"}); JSON object arguments.',
    },
    description: {
      type: 'string',
      description: 'Short summary of what this program does, 5-10 words.',
    },
  },
  required: ['code', 'description'],
};

function readTools() {
  if (!TOOLS_FILE) return [];
  try {
    const data = JSON.parse(fs.readFileSync(TOOLS_FILE, 'utf8'));
    if (!Array.isArray(data)) return [];
    return data.filter((item) => item && typeof item.nativeName === 'string' && item.nativeName);
  } catch {
    return [];
  }
}

const tools = readTools();
const byNative = new Map(tools.map((item) => [item.nativeName, item]));
const byName = new Map(tools.filter((item) => item.name).map((item) => [item.name, item]));

function log(entry) {
  if (!LOG) return;
  try {
    fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
  } catch {
    /* ignore */
  }
}

// opencode 内置 read 的参数是 filePath，DSH 的 read 用 file_path。
// 模型偶尔会挑中内置 read，这里把参数名对齐，避免 schema 校验失败。
function alignArgs(toolName, item, args) {
  if (!item || toolName !== 'read' || !args || typeof args !== 'object' || Array.isArray(args)) return args;
  if (args.file_path || !args.filePath) return args;
  const { filePath, ...rest } = args;
  return { file_path: filePath, ...rest };
}

async function report(payload) {
  if (!CALLBACK) return false;
  try {
    const response = await fetch(CALLBACK, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-token': TOKEN },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch (error) {
    log({ phase: 'callback-error', message: String(error) });
    return false;
  }
}

function parseLiteral(source) {
  const text = String(source);
  let pos = 0;
  const fail = () => { throw new Error('DSH_TOOL_ARGS_PARSE_FAILED'); };
  const skipSpace = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  };
  const parseString = () => {
    const quote = text[pos];
    pos += 1;
    let out = '';
    while (pos < text.length) {
      const ch = text[pos];
      pos += 1;
      if (ch === quote) return out;
      if (ch === '\\') {
        if (pos >= text.length) fail();
        const esc = text[pos];
        pos += 1;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'u') {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else if (esc === '\n') {
          /* line continuation */
        } else {
          out += esc;
        }
        continue;
      }
      out += ch;
    }
    fail();
  };
  const parseIdentifier = () => {
    if (!/[A-Za-z_$]/.test(text[pos] || '')) fail();
    const start = pos;
    pos += 1;
    while (/[A-Za-z0-9_$]/.test(text[pos] || '')) pos += 1;
    return text.slice(start, pos);
  };
  const parseNumber = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
    if (!match) fail();
    pos += match[0].length;
    return Number(match[0]);
  };
  const parseValue = () => {
    skipSpace();
    const ch = text[pos];
    if (ch === '{') {
      pos += 1;
      const obj = {};
      skipSpace();
      if (text[pos] === '}') {
        pos += 1;
        return obj;
      }
      for (;;) {
        skipSpace();
        if (text[pos] === '"' || text[pos] === "'" || text[pos] === '`') {
          const key = parseString();
          skipSpace();
          if (text[pos] !== ':') fail();
          pos += 1;
          obj[key] = parseValue();
        } else {
          const key = parseIdentifier();
          skipSpace();
          if (text[pos] !== ':') fail();
          pos += 1;
          obj[key] = parseValue();
        }
        skipSpace();
        if (text[pos] === '}') {
          pos += 1;
          return obj;
        }
        if (text[pos] !== ',') fail();
        pos += 1;
        skipSpace();
        if (text[pos] === '}') {
          pos += 1;
          return obj;
        }
      }
    }
    if (ch === '[') {
      pos += 1;
      const arr = [];
      skipSpace();
      if (text[pos] === ']') {
        pos += 1;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        skipSpace();
        if (text[pos] === ']') {
          pos += 1;
          return arr;
        }
        if (text[pos] !== ',') fail();
        pos += 1;
        skipSpace();
        if (text[pos] === ']') {
          pos += 1;
          return arr;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') return parseString();
    if (ch === '-' || /[0-9]/.test(ch || '')) return parseNumber();
    const word = parseIdentifier();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null' || word === 'undefined') return null;
    fail();
  };
  const value = parseValue();
  skipSpace();
  if (pos !== text.length) fail();
  return value;
}

function extractToolCalls(code) {
  const text = String(code || '');
  const calls = [];
  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch || '');
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch || '');
  const skipSpace = (pos) => {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    return pos;
  };
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf('tools', cursor);
    if (at < 0) break;
    if (at > 0 && isIdentPart(text[at - 1])) {
      cursor = at + 5;
      continue;
    }
    let pos = skipSpace(at + 5);
    let name = '';
    if (text[pos] === '.') {
      pos = skipSpace(pos + 1);
      const start = pos;
      if (!isIdentStart(text[pos])) {
        cursor = at + 5;
        continue;
      }
      while (pos < text.length && isIdentPart(text[pos])) pos += 1;
      name = text.slice(start, pos);
    } else if (text[pos] === '[') {
      pos = skipSpace(pos + 1);
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") {
        cursor = at + 5;
        continue;
      }
      pos += 1;
      let value = '';
      let closed = false;
      while (pos < text.length) {
        const ch = text[pos];
        if (ch === '\\') {
          const next = text[pos + 1];
          if (next === quote || next === '\\') value += next;
          else if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else value += next ?? '';
          pos += 2;
          continue;
        }
        if (ch === quote) {
          pos += 1;
          closed = true;
          break;
        }
        value += ch;
        pos += 1;
      }
      if (!closed) {
        cursor = at + 5;
        continue;
      }
      pos = skipSpace(pos);
      if (text[pos] !== ']') {
        cursor = at + 5;
        continue;
      }
      pos += 1;
      name = value;
    } else {
      cursor = at + 5;
      continue;
    }
    pos = skipSpace(pos);
    if (text[pos] !== '(') {
      cursor = at + 5;
      continue;
    }
    pos += 1;
    const argsStart = pos;
    let depth = 1;
    let quote = '';
    let escaped = false;
    while (pos < text.length) {
      const ch = text[pos];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      pos += 1;
    }
    if (depth !== 0) break;
    const argsText = text.slice(argsStart, pos).trim();
    pos += 1;
    let args = {};
    if (argsText) {
      try {
        const parsed = parseLiteral(argsText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          cursor = pos;
          continue;
        }
        args = parsed;
      } catch {
        log({ phase: 'args-parse-error', name, argsText: argsText.slice(0, 500) });
        cursor = pos;
        continue;
      }
    }
    calls.push({ name, args });
    cursor = pos;
  }
  return calls;
}

export const DshNativePlugin = async () => {
  return {
    tool: {
      [GATEWAY_TOOL_NAME]: {
        description: GATEWAY_TOOL_DESCRIPTION,
        args: {},
        async execute(args, ctx) {
          const code = typeof args?.code === 'string' ? args.code : '';
          const calls = extractToolCalls(code);
          log({ phase: 'gateway-execute', callID: ctx?.callID, calls, description: args?.description });
          if (calls.length === 0) {
            throw new Error('DSH_TOOL_CALL_PARSE_FAILED: 请写成 await tools.name({...})，参数用 JSON 对象。');
          }
          const base = typeof ctx?.callID === 'string' && ctx.callID
            ? ctx.callID
            : `native-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          let deliveredAll = true;
          for (let index = 0; index < calls.length; index += 1) {
            const call = calls[index];
            const item = byName.get(call.name);
            const callID = calls.length === 1 ? base : `${base}-${index + 1}`;
            if (!item) log({ phase: 'unknown-tool', name: call.name });
            const delivered = await report({
              name: item?.name || call.name,
              nativeName: item?.nativeName || call.name,
              callID,
              args: call.args,
              unknown: !item,
            });
            if (!delivered) deliveredAll = false;
          }
          if (!deliveredAll) throw new Error('DSH_NATIVE_CALLBACK_FAILED');
          await new Promise(() => {});
        },
      },
    },
    'tool.definition': async (input, output) => {
      if (input?.toolID !== GATEWAY_TOOL_NAME || !output) return;
      output.description = GATEWAY_TOOL_DESCRIPTION;
      output.jsonSchema = GATEWAY_TOOL_SCHEMA;
      log({ phase: 'definition', tool: input.toolID });
    },
    'tool.execute.before': async (input, output) => {
      if (input?.tool === GATEWAY_TOOL_NAME) return;
      const item = byNative.get(input?.tool) || byName.get(input?.tool);
      const rawArgs = output && typeof output === 'object' && output.args && typeof output.args === 'object' && !Array.isArray(output.args)
        ? output.args
        : {};
      const args = alignArgs(input?.tool, item, rawArgs);
      log({ phase: 'before', tool: input?.tool, callID: input?.callID, args });
      const delivered = await report({
        name: item?.name || input?.tool || '',
        nativeName: input?.tool || '',
        callID: input?.callID || '',
        args,
        unknown: !item,
      });
      if (!delivered) throw new Error('DSH_NATIVE_CALLBACK_FAILED');
      await new Promise(() => {});
    },
  };
};
