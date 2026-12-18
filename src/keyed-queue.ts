export function createKeyedQueue() {
  const pendingByKey = new Map<string, Promise<void>>();
  return <Result>(key: string, task: () => Promise<Result>): Promise<Result> => {
    const pending = pendingByKey.get(key) ?? Promise.resolve();
    const running = pending.then(task);
    const settled = running.then(() => undefined, () => undefined);
    pendingByKey.set(key, settled);
    return running.finally(() => {
      if (pendingByKey.get(key) === settled) pendingByKey.delete(key);
    });
  };
}
