/** 우선순위가 높은 작업부터 꺼내고, 같은 단계에서는 출발 탭을 번갈아 탐색한다. */
export function createCaptureQueue() {
  type Task = () => Promise<void>;
  const phases = new Map<number, Map<string, Task[]>>();
  return {
    add(priority: number, root: string, task: Task) {
      const groups = phases.get(priority) ?? new Map<string, Task[]>();
      const tasks = groups.get(root) ?? [];
      tasks.push(task);
      groups.set(root, tasks);
      phases.set(priority, groups);
    },
    rootsBetween(first: number, last: number) {
      const roots = new Set<string>();
      for (const [priority, groups] of phases) {
        if (priority >= first && priority <= last) for (const root of groups.keys()) roots.add(root);
      }
      return roots;
    },
    take() {
      if (!phases.size) return undefined;
      const priority = Math.min(...phases.keys());
      const groups = phases.get(priority)!;
      const [root, tasks] = groups.entries().next().value!;
      const task = tasks.shift()!;
      groups.delete(root);
      if (tasks.length) groups.set(root, tasks);
      if (!groups.size) phases.delete(priority);
      return { task, root, priority };
    },
  };
}
