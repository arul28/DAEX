import { parentPort } from "node:worker_threads";
import * as babel from "@babel/core";

const REACT_COMPILER_PLUGINS = [["babel-plugin-react-compiler", { target: "18" }]];

parentPort.on("message", async ({ id, code, filename, filepath, isTs, isJsx, sourceMaps, root }) => {
  try {
    const parserPlugins = [];
    if (isJsx) parserPlugins.push("jsx");
    if (isTs) parserPlugins.push("typescript");
    const result = await babel.transformAsync(code, {
      babelrc: false,
      configFile: false,
      root,
      filename,
      sourceFileName: filepath,
      retainLines: false,
      parserOpts: {
        sourceType: "module",
        allowAwaitOutsideFunction: true,
        plugins: parserPlugins,
      },
      generatorOpts: {
        importAttributesKeyword: "with",
        decoratorsBeforeExport: true,
      },
      plugins: REACT_COMPILER_PLUGINS,
      sourceMaps,
    });
    parentPort.postMessage({
      id,
      code: result?.code ?? null,
      map: result?.map ?? null,
    });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) },
    });
  }
});
