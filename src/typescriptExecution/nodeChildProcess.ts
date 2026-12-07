/** Read the Node binary and its restricted environment when starting each child. */
export function nodeChildProcessOptions() {
  return {
    nodeBinary: process.env.NIMBLINGS_NODE_BINARY ?? 'node',
    env: { PATH: process.env.PATH },
  }
}
