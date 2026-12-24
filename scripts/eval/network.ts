// A task's container may reach the public internet and nothing else: not this machine, not its private networks, not the
// tailnet. Docker alone allows all of them, so on Linux the benchmark's own network gets firewall rules of its own.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces, platform } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { sha256 } from '../../server/src/lib/ids.ts';
import { DNS, LABEL, NETWORK, TOOLS_IMAGE } from './names.ts';
import { attempt, sh, STATE } from './shell.ts';

export const IS_LINUX = platform() === 'linux';

// The network's interface on this machine, which is how a rule knows a packet is a task's.
const BRIDGE = 'cswe-eval0';

// The table whose chains a packet passes before those of `filter`. There Docker, Tailscale and firewalls put rules that
// accept a packet for good, also in front of ours when they restart in the middle of a run.
const TABLE = ['-t', 'mangle'];
const TO_HOST = 'CLOUD-SWE-EVAL-IN';
const TO_ELSEWHERE = 'CLOUD-SWE-EVAL-FWD';

// Private, link-local, carrier-grade NAT (the tailnet's), this-machine, test, multicast and reserved ranges.
const NOT_PUBLIC = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

const REPLIES = ['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED'];

/** Each chain's rules in order. Dropped, never refused, so a refusal seen from inside means a packet got through. */
const chains = (uplink: string) => [
  {
    name: TO_HOST,
    hook: 'INPUT',
    rules: [
      [...REPLIES, '-j', 'ACCEPT'],
      ['-j', 'DROP'],
    ],
  },
  {
    name: TO_ELSEWHERE,
    hook: 'FORWARD',
    rules: [
      [...REPLIES, '-j', 'RETURN'],
      ...NOT_PUBLIC.map((range) => ['-d', range, '-j', 'DROP']),
      // Whatever the address: another container's network and a VPN are other interfaces than the way out.
      ['!', '-o', uplink, '-j', 'DROP'],
    ],
  },
];

// The network has no IPv6. These hold should a container get an address anyway.
const IPV6_HOOKS = ['INPUT', 'FORWARD'];
const dropIpv6 = ['-i', BRIDGE, '-j', 'DROP'];
const asRoot = process.getuid?.() === 0 ? [] : ['sudo', '-n'];
const table = (tool: 'iptables' | 'ip6tables', args: string[]) => [...asRoot, tool, '-w', ...TABLE, ...args];

async function uplink(): Promise<string> {
  const device = /\bdev (\S+)/.exec(await sh(['ip', '-4', 'route', 'show', 'default']))?.[1];

  if (!device) throw new Error('This machine has no default IPv4 route');

  return device;
}

export async function removeFirewall() {
  if (!IS_LINUX) return;

  for (const { name, hook } of chains('')) {
    // One jump at most is there, but a run cut off in between could have left two.
    while ((await attempt(table('iptables', ['-D', hook, '-i', BRIDGE, '-j', name]), {}, true)).code === 0);
    await attempt(table('iptables', ['-F', name]), {}, true);
    await attempt(table('iptables', ['-X', name]), {}, true);
  }

  for (const hook of IPV6_HOOKS)
    while ((await attempt(table('ip6tables', ['-D', hook, ...dropIpv6]), {}, true)).code === 0);
}

async function applyFirewall() {
  await removeFirewall();

  for (const { name, hook, rules } of chains(await uplink())) {
    await sh(table('iptables', ['-N', name]));
    for (const rule of rules) await sh(table('iptables', ['-A', name, ...rule]));
    // First, before any rule that would already accept the packet.
    await sh(table('iptables', ['-I', hook, '1', '-i', BRIDGE, '-j', name]));
  }

  for (const hook of IPV6_HOOKS) await sh(table('ip6tables', ['-I', hook, '1', ...dropIpv6]));
}

/** Throws unless ours is the first rule: a firewall reload or a Docker restart between two tasks can remove it. */
export async function requireFirewall() {
  if (!IS_LINUX) return;

  const first = async (tool: 'iptables' | 'ip6tables', hook: string, end: string) => {
    const rule = (await sh(table(tool, ['-S', hook, '1']))).trim();
    if (rule !== `-A ${hook} -i ${BRIDGE} -j ${end}`) throw new Error(`The first ${tool} rule of ${hook} is not ours`);
  };

  for (const { name, hook } of chains('')) await first('iptables', hook, name);
  for (const hook of IPV6_HOOKS) await first('ip6tables', hook, 'DROP');
}

/** Makes the benchmark's own network, closed off before any container is on it. */
export async function createNetwork() {
  const options = IS_LINUX ? ['--opt', `com.docker.network.bridge.name=${BRIDGE}`] : [];
  await sh(['docker', 'network', 'create', '--label', LABEL, '--ipv6=false', ...options, NETWORK]);
  if (IS_LINUX) await applyFirewall();
}

type Target = { host: string; port: number };

const text = ({ host, port }: Target) => `${host.includes(':') ? `[${host}]` : host}:${port}`;

function target(address: string): Target {
  const { hostname, port } = new URL(`tcp://${address}`);

  if (!hostname || !port) throw new Error(`${address} is not an address with a port, such as 192.0.2.1:22`);

  return { host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) };
}

const Answers = z.record(z.string(), z.string());

// Runs in Node, here and in a container. Any answer counts as reached, a refusal too: only silence is a block.
const PROBE = `
const net = require('node:net');
const all = JSON.parse(process.argv[1]).map(([name, host, port]) => new Promise((done) => {
  const socket = net.connect({ host, port, timeout: 4000 });
  const end = (answer) => { socket.destroy(); done([name, answer]); };
  socket.on('connect', () => end('reached')).on('timeout', () => end('blocked'));
  socket.on('error', ({ code }) =>
    end(['ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'EADDRNOTAVAIL'].includes(code) ? 'blocked' : 'reached: ' + code));
}));
Promise.all(all).then((answers) => console.log(JSON.stringify(Object.fromEntries(answers))));`;

const probeArguments = (targets: Target[]) => [
  '-e',
  PROBE,
  JSON.stringify(targets.map((one) => [text(one), one.host, one.port])),
];

const fromHere = async (targets: Target[]) =>
  Answers.parse(JSON.parse(await sh([process.execPath, ...probeArguments(targets)])));

const fromContainer = async (targets: Target[]) =>
  Answers.parse(
    JSON.parse(
      await sh(
        [
          ['docker', 'run', '--rm', '--label', LABEL, '--network', NETWORK, ...DNS],
          ['--entrypoint', '/opt/cloud-swe-eval/bin/node', TOOLS_IMAGE, ...probeArguments(targets)],
        ].flat(),
      ),
    ),
  );

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

// Without these two a container with no network at all would pass. The name proves that DNS works.
const INTERNET: Target[] = [
  { host: '1.1.1.1', port: 443 },
  { host: 'github.com', port: 443 },
];

/** Tries every address from a container on the benchmark's network, and prints what answered. True when none did. */
async function probe(addresses: readonly string[]): Promise<boolean> {
  const asked = addresses.map(target);

  const own = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter(({ internal, scopeid }) => !internal && !scopeid)
    .map(({ address }) => address);

  // Not in the list above while no container is on the network, yet it is this machine's nearest address.
  const gateway = await sh(['docker', 'network', 'inspect', '--format', '{{(index .IPAM.Config 0).Gateway}}', NETWORK]);

  // Every port asked about, and SSH, on each of this machine's own addresses. A service on loopback is tried this way
  // too: inside a container loopback is the container itself.
  const ports = new Set([22, ...asked.map(({ port }) => port)]);
  const here = [gateway.trim(), ...own].flatMap((host) => [...ports].map((port) => ({ host, port })));
  const elsewhere = asked.filter(({ host }) => !LOOPBACK.includes(host));
  const metadata = { host: '169.254.169.254', port: 80 };
  const closed = [...new Map([...elsewhere, ...here, metadata].map((one) => [text(one), one])).values()];
  const [outside, inside] = await Promise.all([fromHere(asked), fromContainer([...closed, ...INTERNET])]);
  let passed = true;

  for (const one of asked) {
    // An address nobody answers at proves nothing about the rules.
    if (outside[text(one)] === 'reached') continue;
    console.log(`FAIL  ${text(one)} doesn't answer this machine either, so it proves nothing`);
    passed = false;
  }

  for (const one of closed) {
    const blocked = inside[text(one)] === 'blocked';
    console.log(`${blocked ? 'ok  ' : 'FAIL'}  ${text(one)} from a container: ${inside[text(one)]}`);
    passed &&= blocked;
  }

  for (const one of INTERNET) {
    const open = inside[text(one)] === 'reached';
    console.log(`${open ? 'ok  ' : 'FAIL'}  ${text(one)} from a container: ${inside[text(one)]} (must be reached)`);
    passed &&= open;
  }

  return passed;
}

const PROOF = join(STATE, 'isolation.json');
const Proof = z.object({ boot: z.string(), rules: z.string(), addresses: z.array(z.string()).min(1) });

const thisBoot = async () => ({
  boot: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
  rules: sha256(JSON.stringify(chains(await uplink()))),
});

/** Checks the addresses and remembers that they passed. The network must be up. */
export async function proveIsolation(addresses: readonly string[]) {
  if (addresses.length === 0)
    throw new Error('Name what must be out of reach, such as the live server, SSH and a tailnet address, as host:port');

  if (!(await probe(addresses))) throw new Error('A task could reach what it must not, or the check proved nothing');
  await Bun.write(PROOF, JSON.stringify({ ...(await thisBoot()), addresses }));
}

/** Throws unless `isolation` passed since this machine started, with these rules, and still does. */
export async function requireIsolation() {
  const proof = existsSync(PROOF) ? Proof.parse(JSON.parse(await readFile(PROOF, 'utf8'))) : undefined;
  const { boot, rules } = await thisBoot();

  if (proof?.boot !== boot || proof.rules !== rules)
    throw new Error('Run `bun scripts/eval.ts isolation <host:port …>` first: it has not passed since this boot');

  if (!(await probe(proof.addresses))) throw new Error('The isolation check no longer passes');
}
