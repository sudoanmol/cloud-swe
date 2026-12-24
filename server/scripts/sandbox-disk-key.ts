// Writes the key of the sandbox server's data disk, for its first install (sandbox-host/deploy/README.md). Only into a
// pipe: on a terminal it would stay in the scrollback.

import { MasterKey } from '../src/db/vault.ts';
import { sandboxDiskKey } from '../src/sandboxes/vm.ts';

if (process.stdout.isTTY) throw new Error('Pipe this into sandbox-host/deploy/deploy.sh; it never prints the key.');

process.stdout.write(sandboxDiskKey(MasterKey.parse(process.env.MASTER_KEY)));
