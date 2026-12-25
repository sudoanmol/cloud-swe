// Loaded into a benchmark's server before its own code.

// Its GitHub App is made up, so GitHub would refuse it on every
// command, and the model would read a warning about that each time. This answers as GitHub does for a real App that is
// installed nowhere. Every other request goes out as it is.

const send = globalThis.fetch;

const answer = async (input: string | URL | Request, init?: RequestInit) =>
  new URL(input instanceof Request ? input.url : input).href.startsWith('https://api.github.com/app/installations')
    ? Response.json([])
    : send(input, init);

globalThis.fetch = Object.assign(answer, { preconnect: send.preconnect });

// The benchmark holds the other end of this pipe. When it is killed the pipe closes, and a server that nobody watches must
// not go on spending.
process.stdin.on('close', () => process.exit(1)).resume();
