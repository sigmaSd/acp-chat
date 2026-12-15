// This computer on the user's tailnet (Tailscale), for the gateway's second listener: its addresses, its names,
// and whether a peer is one of the user's own devices. Taken from helix-top's src/tailnet.ts, in the shape the
// planned `@sigmasd/tailnet` package gives (self, Peers; helix-top's docs/plans/tailnet-package.md): replace
// this file with that package once it exists.
//
// Who may connect: `tailscale whois <its address>` must name a device of the same Tailscale user as this one,
// and not a tagged one (a server, a device shared in by someone else). Your own devices, nothing else on the
// tailnet. The answer is kept a few minutes per address. No key: the device is the sign-in.
//
// Without Tailscale (not installed, stopped, logged out) `tailnetSelf` throws, and the caller carries on
// without the tailnet.

import { execFile } from "node:child_process";

/** Runs the Tailscale CLI with `args`; its output, or a rejection. Tests pass a fake. */
export type TailscaleRunner = (args: string[]) => Promise<string>;

export const cliTailscale: TailscaleRunner = (args) =>
  new Promise((resolve, reject) =>
    execFile("tailscale", args, { timeout: 10_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr || error.message).trim())) : resolve(stdout),
    ),
  );

/** This machine on the tailnet. */
export type TailnetSelf = {
  /** Its machine name (fedora-2). */
  name: string;
  /** Its full name (fedora-2.tailXXXX.ts.net). */
  dnsName: string;
  /** Its Tailscale addresses, IPv4 first: the only ones the tailnet listener listens on. */
  ips: string[];
  /** The Tailscale user that owns it: a peer must be owned by the same. */
  user: number;
};

/** This machine's Tailscale side, or why there is none (Tailscale not installed, logged out, stopped). */
export async function tailnetSelf(run: TailscaleRunner): Promise<TailnetSelf> {
  const status = JSON.parse(await run(["status", "--json"])) as {
    BackendState?: string;
    Self?: { DNSName?: string; TailscaleIPs?: string[]; UserID?: number };
  };
  if (status.BackendState !== "Running")
    throw new Error(`Tailscale is ${status.BackendState ?? "not running"}`);
  const dnsName = (status.Self?.DNSName ?? "").replace(/\.$/, "");
  const ips = [...(status.Self?.TailscaleIPs ?? [])].sort(
    (a, b) => Number(a.includes(":")) - Number(b.includes(":")),
  );
  if (!dnsName || ips.length === 0 || !status.Self?.UserID)
    throw new Error("Tailscale gave no address for this machine");
  return { name: dnsName.split(".")[0], dnsName, ips, user: status.Self.UserID };
}

/** The Host header values a tailnet listener answers to: its names and addresses, on its port. */
export function tailnetHosts(self: TailnetSelf, port: number): string[] {
  return [self.name, self.dnsName, ...self.ips.map((ip) => (ip.includes(":") ? `[${ip}]` : ip))].map((host) =>
    `${host}:${port}`.toLowerCase(),
  );
}

const KEEP_YES = 5 * 60_000;
const KEEP_NO = 30_000;

/** Answers "is this peer one of my own devices?", from `tailscale whois`, kept a while per address. */
export class Peers {
  readonly #run: TailscaleRunner;
  readonly #user: number;
  readonly #known = new Map<string, { ok: boolean; until: number }>();
  now: () => number = () => Date.now();

  constructor(run: TailscaleRunner, user: number) {
    this.#run = run;
    this.#user = user;
  }

  async allowed(address: string | undefined): Promise<boolean> {
    if (!address) return false;
    const ip = address.replace(/^::ffff:/, "");
    const known = this.#known.get(ip);
    if (known && known.until > this.now()) return known.ok;
    let ok = false;
    try {
      const who = JSON.parse(await this.#run(["whois", "--json", ip])) as {
        Node?: { User?: number; Tags?: string[] | null };
      };
      ok = who.Node?.User === this.#user && !who.Node.Tags?.length;
    } catch {
      // not a tailnet peer ("peer not found"), or Tailscale not answering: refused
    }
    this.#known.set(ip, { ok, until: this.now() + (ok ? KEEP_YES : KEEP_NO) });
    return ok;
  }
}
