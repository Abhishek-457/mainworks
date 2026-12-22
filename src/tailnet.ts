// This host's tailnet: `up` serves each install tailnet-only with `tailscale serve` (never Funnel), and
// `install move` turns that mapping off on the source host.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** This host's Tailscale node from `tailscale status --json`; no Tailscale, or one not running, is no tailnet (the install carries on locally). */
export async function readTailnet(): Promise<{ dnsName: string | null; ip: string | null; deviceId: string | null } | null> {
  try {
    const self = JSON.parse((await promisify(execFile)('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 10_000 })).stdout)?.Self;
    if (!self || self.Online === false) return null;
    const ip = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.find((address: unknown) => typeof address === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(address)) ?? null : null;
    const deviceId = typeof self?.ID === 'string' && self.ID ? self.ID : null;
    return typeof self?.DNSName === 'string' || ip ? { dnsName: typeof self?.DNSName === 'string' && self.DNSName ? self.DNSName : null, ip, deviceId } : null;
  } catch { return null; }
}
export type ServeStatus = { TCP?: Record<string, { HTTPS?: boolean }>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
/** Whether a handler at ADDRESS proxies to this install's loopback PORT, or its serve socket on that port (GY-3486). */
export const servesInstall = (address: string, proxy: string | undefined, port: string) => {
  try {
    const parsed = new URL(proxy!);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && (parsed.port || (parsed.protocol === 'https:' ? '443' : '80')) === port) return true;
  } catch { /* not a URL */ }
  return !!proxy?.startsWith('unix:') && address.slice(address.lastIndexOf(':') + 1) === port;
};

type Tailscale = (args: string[]) => Promise<string>;
const tailscaleCli: Tailscale = async args => (await promisify(execFile)('tailscale', args, { encoding: 'utf8', timeout: 30_000 })).stdout;
/**
 * GY-5349: on upgrade, move this install's tailnet mapping from its loopback PORT to its serve SOCKET, the one
 * place Tailscale-User-Login is trusted, so tailnet browsers sign in without a token. One line, or null when nothing moved.
 */
export async function pointServeAtSocket(port: string, socket: string, tailscale: Tailscale = tailscaleCli): Promise<string | null> {
  let status: ServeStatus;
  try { status = JSON.parse(await tailscale(['serve', 'status', '--json'])) ?? {}; } catch { return null; }
  const moved: string[] = [];
  for (const [address, web] of Object.entries(status.Web ?? {})) {
    const proxies = Object.values(web?.Handlers ?? {}).map(handler => handler?.Proxy), servedPort = address.slice(address.lastIndexOf(':') + 1);
    if (!proxies.length || !proxies.every(proxy => servesInstall(address, proxy, port)) || proxies.every(proxy => proxy === `unix:${socket}`)) continue;
    const flag = status.TCP?.[servedPort]?.HTTPS ? `--https=${servedPort}` : `--http=${servedPort}`;
    try { await tailscale(['serve', '--bg', flag, `unix:${socket}`]); moved.push(servedPort); }
    catch (error: any) { return `tailscale serve ${flag} unix:${socket} did not finish (${String(error?.stderr || error?.message || error).trim().split('\n')[0]}); tailnet browsers still need a token until you run it.`; }
  }
  return moved.length ? `The tailnet now reaches the dashboard through its serve socket (port ${moved.join(', ')}), so tailnet browsers need no token.` : null;
}
