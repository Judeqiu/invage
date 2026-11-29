import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './projection-job.ts' : './projection-job.js', import.meta.url));

export function runProjectionProcess(userId: string, mode: 'true' | 'false' | 'retained'): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = fork(entry, [userId, mode], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let ready = false;
    child.on('message', value => {
      ready = typeof value === 'object' && value !== null && 'ready' in value && value.ready === true;
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (ready && code === 0) resolve();
      else reject(new Error(`Portfolio calculation did not complete (${signal ?? code})`));
    });
  });
}

/** The web service owns scheduling and status only. Each calculation has its own heap. */
export function createProjectionProcessRefresher() {
  let tail: Promise<void> = Promise.resolve();
  const pending = new Map<string, { force: boolean; work: Promise<void> }>();
  const refresh = (userId: string, force = false): Promise<void> => {
    const previous = pending.get(userId);
    if (previous && (!force || previous.force)) return previous.work;
    const work = tail.catch(() => {}).then(() => runProjectionProcess(userId, force ? 'true' : 'false'));
    pending.set(userId, { force, work });
    tail = work;
    const clear = () => { if (pending.get(userId)?.work === work) pending.delete(userId); };
    void work.then(clear, clear);
    return work;
  };
  return Object.assign(refresh, { drain: async () => { await tail.catch(() => {}); } });
}
