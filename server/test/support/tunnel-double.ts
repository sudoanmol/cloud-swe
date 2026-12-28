import { z } from 'zod';

import { CLOUD_RECORDS } from '../../src/sandboxes/cloud.ts';
import type { Intercept } from './lifecycle-rig.ts';
import { inside } from './sandbox-double.ts';

const Headers = z.record(z.string(), z.record(z.string(), z.string()));
const HeadersOnly = z.object({ headers: Headers });

const Opened = z.looseObject({
  address: z.string(),
  hostKey: z.string().optional(),
  gateway: z.object({ address: z.string(), token: z.string(), fingerprint: z.string() }).optional(),
  headers: Headers,
});

type Opened = z.infer<typeof Opened>;

/** What the double of a provider says of its sandboxes. */
type Sandboxes = {
  /** The Docker double's sandbox that does what is asked of this one, if there is one. */
  workspaceOf(id: string): string | undefined;
  isAwake(id: string): boolean;
  /** Whether this is the way into it. */
  letsIn(id: string, wanted: Opened): boolean;
  /** How long it takes to connect to one, or to give up. */
  connectMs(): number;
};

/**
 * A double of the service that holds the tunnels (tunnels/host/tunnels.go). What runs in a provider's sandbox runs in the
 * Docker double.
 */
export function tunnelDouble(sandboxes: Sandboxes) {
  /** The open tunnels, by sandbox. */
  const tunnels = new Map<string, Opened>();
  /** The commands that reached a sandbox. */
  const commands: string[] = [];
  /** Closing a tunnel ends one that is being opened too. */
  const opening = new Map<string, symbol>();
  const no = (status: number, error: string) => Response.json({ error }, { status });

  async function tunnel(request: Parameters<Intercept>[0]): Promise<Response> {
    const { method, body } = request;
    const [, , what, id = '', route = ''] = request.path.split('/');

    if (what === 'identity')
      return Response.json({ sshKey: 'ssh-ed25519 of-the-tunnels', certificate: 'of-the-authority' });

    if (method === 'DELETE') {
      tunnels.delete(id);
      opening.delete(id);

      return Response.json({});
    }

    if (method === 'PUT' && route === 'early') return Response.json({});

    if (method === 'PUT' && !route) {
      const wanted = Opened.parse(JSON.parse(body));
      const turn = Symbol('one that opens');
      opening.set(id, turn);
      await Bun.sleep(sandboxes.connectMs());

      if (opening.get(id) !== turn || !sandboxes.isAwake(id) || !sandboxes.letsIn(id, wanted))
        return no(502, 'unreachable');
      tunnels.set(id, wanted);

      return Response.json({});
    }

    const open = tunnels.get(id);
    const workspaceId = sandboxes.workspaceOf(id);

    if (!open || !workspaceId) return no(409, 'paused');

    // The machine is gone, and the service gives the tunnel up.
    if (!sandboxes.isAwake(id)) {
      tunnels.delete(id);

      return no(409, 'paused');
    }

    if (route === 'headers') {
      open.headers = HeadersOnly.parse(JSON.parse(body)).headers;

      return Response.json({});
    }

    if (route === 'commands') commands.push(body);

    // All sandboxes of the Docker double have their records in one folder. A copy must delete its own alone.
    return inside(workspaceId, route, { ...request, body: body.replace(`find ${CLOUD_RECORDS}`, 'find records') });
  }

  return { tunnels, commands, tunnel };
}
