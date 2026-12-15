import { expect, test } from "vite-plus/test";
import { adaptersFolder } from "../src/gateway-adapters.ts";

test("gateway adapters: they go in the gateway's own data folder", () => {
  expect(adaptersFolder({ XDG_DATA_HOME: "/data" }, "linux")).toBe("/data/acp-gateway/adapters");
  expect(adaptersFolder({ LOCALAPPDATA: "C:\\Local" }, "win32")).toMatch(/acp-gateway[\\/]adapters$/);
});
