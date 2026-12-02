export function createProcessRunner({ signal, checkCancelled }) {
  return async function run(command, timeout, capture = false, onSpawn) {
    checkCancelled();
    const child = Bun.spawn(command, {
      stdout: capture ? 'pipe' : 'inherit',
      stderr: 'inherit',
      stdin: 'ignore',
    });
    onSpawn?.();
    const output = capture ? new Response(child.stdout).text() : Promise.resolve('');
    const terminate = () => child.kill('SIGTERM');
    signal.addEventListener('abort', terminate, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeout);
    try {
      const code = await child.exited,
        text = await output;
      checkCancelled();
      if (!capture && timedOut)
        throw Object.assign(new Error(`Build step timed out after ${timeout / 1000} seconds`), {
          exitCode: 124,
          timeoutMs: timeout,
        });
      if (!capture && code !== 0)
        throw Object.assign(new Error(`Build step exited ${code}`), { exitCode: code });
      return { code, text };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', terminate);
    }
  };
}
