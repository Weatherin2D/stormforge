const fs = require("fs");

function repairShader(src) {
  let binding = 0;
  let out = src.replace(/@group\(\) @binding\(\)/g, () => {
    const line = `@group(1) @binding(${binding})`;
    binding += 1;
    return line;
  });
  out = out.replace(/@builtin\(\)/g, "@builtin(global_invocation_id)");
  out = out.replace(/@compute @workgroup_size\(\)/g, () => {
    if (out.includes("arrayLength(") && /workgroup_size/.test("x")) {
      // decided below per shader body
    }
    return "@compute @workgroup_size(__WG__)";
  });
  const usesZ = /\bid\.z\b/.test(out);
  const usesArrayLength = out.includes("arrayLength(");
  const isPackVolume = out.includes("outPack") && out.includes("dnx");
  let wg = "16, 16";
  if (isPackVolume) wg = "4, 4, 4";
  else if (usesArrayLength) wg = "64, 1, 1";
  else if (usesZ) wg = "16, 16, 1";
  out = out.replace(/@compute @workgroup_size\(__WG__\)/g, `@compute @workgroup_size(${wg})`);
  return out;
}

for (const file of ["src/sim/webgpuWarmPack.ts", "src/sim/WebGPUBackend.ts"]) {
  let text = fs.readFileSync(file, "utf8");
  text = text.replace(/\/\* wgsl \*\/ `([\s\S]*?)`/g, (all, body) => {
    return "/* wgsl */ `" + repairShader(body) + "`";
  });
  fs.writeFileSync(file, text);
  console.log("repaired", file);
}
