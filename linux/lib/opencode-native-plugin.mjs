import fs from 'node:fs';

const TOOLS_FILE = process.env.DSH_OC_TOOLS_FILE || '';
const CALLBACK = process.env.DSH_OC_CALLBACK || '';
const TOKEN = process.env.DSH_OC_TOKEN || '';
const LOG = process.env.DSH_OC_PLUGIN_LOG || '';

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

export const DshNativePlugin = async () => {
  const tool = {};
  for (const item of tools) {
    tool[item.nativeName] = {
      description: String(item.description || item.name || item.nativeName),
      args: {},
      async execute(args) {
        const callID = `native-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        log({ phase: 'execute-fallback', tool: item.nativeName, callID, args });
        await report({
          name: item.name,
          nativeName: item.nativeName,
          callID,
          args: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
        });
        throw new Error('DSH_NATIVE_INTERCEPTED');
      },
    };
  }

  return {
    tool,
    'tool.definition': async (input, output) => {
      const item = byNative.get(input?.toolID);
      if (!item || !output) return;
      const schema = item.parameters && typeof item.parameters === 'object' && !Array.isArray(item.parameters)
        ? item.parameters
        : { type: 'object', properties: {} };
      output.description = String(item.description || item.name || item.nativeName);
      output.jsonSchema = schema;
      log({ phase: 'definition', tool: input.toolID });
    },
    'tool.execute.before': async (input, output) => {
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
