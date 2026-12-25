// What the benchmark calls its own things in Docker, so it can find them again and never touch another's.

/** The same for every checkout: they take turns on a machine, and each cleans up after any that was killed. */
export const LABEL = 'cloud-swe-eval';
export const TOOLS_IMAGE = 'cloud-swe-eval-tools';
export const EXEC_IMAGE = 'cloud-swe-eval-exec';
export const NETWORK = 'cloud-swe-eval';

/** Public resolvers: this machine's own may be on the tailnet, which is blocked and would tell a task its names. */
export const DNS = ['--dns', '1.1.1.1', '--dns', '8.8.8.8'];
