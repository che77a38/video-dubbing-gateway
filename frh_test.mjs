import { createSandboxWindow, loadService } from "/tmp/vdg/extension/tests/helpers/load-service.mjs";
const { window } = await createSandboxWindow();
loadService("pipelines/standard.js", window);
const api = window.LumeoStandardPipeline;
console.log("导出的键:", Object.keys(api).filter((k) => /find|repeat/i.test(k)).join(",") || "没有导出");
