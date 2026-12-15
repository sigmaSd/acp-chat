import { expect, test } from "vite-plus/test";
import { adaptersFolder, unitFile } from "../src/gateway-service.ts";

test("gateway service: the unit runs the command with the shell's PATH, its words quoted", () => {
  const unit = unitFile(["/usr/bin/node", "/home/me/my apps/gateway-cli.mjs", "--root", 'a"b\\c%d'], "/a:/b");
  expect(unit).toContain(
    'ExecStart="/usr/bin/node" "/home/me/my apps/gateway-cli.mjs" "--root" "a\\"b\\\\c%%d"',
  );
  expect(unit).toContain('Environment="PATH=/a:/b"');
  expect(unit).toContain("WantedBy=default.target");
});

test("gateway service: the adapters go in the gateway's own data folder", () => {
  expect(adaptersFolder({ XDG_DATA_HOME: "/data" }, "linux")).toBe("/data/acp-gateway/adapters");
  expect(adaptersFolder({ LOCALAPPDATA: "C:\\Local" }, "win32")).toMatch(/acp-gateway[\\/]adapters$/);
});
