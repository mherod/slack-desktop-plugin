const INTERRUPT_GRACE_MS = 2000;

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
    let escalation;
    const terminate = () => {
      if (capture) {
        child.kill('SIGTERM');
        return;
      }
      // swift-driver gives each compiler its own process group and stops them only
      // on SIGINT. SIGTERM ends the driver alone and leaves its compilers running.
      child.kill('SIGINT');
      escalation ??= setTimeout(() => child.kill('SIGTERM'), INTERRUPT_GRACE_MS);
    };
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
      clearTimeout(escalation);
      signal.removeEventListener('abort', terminate);
    }
  };
}
