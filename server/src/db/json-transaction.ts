import type { Data, ProjectRecord, SprintRecord, TodoRecord } from './records.js';
import { StorageError, type ReadTx, type WriteScope, type WriteTx } from './storage.js';
import { assertStorageText } from './storage-text.js';

const projectFields = ['name', 'key', 'description', 'nextTodoNumber', 'nextSprintNumber', 'updatedAt'] as const;
const sprintFields = ['name', 'goal', 'startDate', 'endDate', 'status', 'startedAt', 'completedAt', 'completedStats', 'summary', 'updatedAt'] as const;
const todoFields = ['sprintId', 'title', 'description', 'type', 'status', 'priority', 'storyPoints', 'labels', 'dueDate', 'updatedAt', 'completedAt'] as const;
const sprintRank = { active: 0, planned: 1, completed: 2 };

function applyPatch<T, K extends keyof T>(target: T, patch: Partial<Pick<T, K>>, keys: readonly K[]) {
  for (const key of keys) {
    const value = patch[key];
    if (value !== undefined) target[key] = structuredClone(value);
  }
}

function insert<T extends { id: string }>(rows: T[], record: T) {
  if (rows.some((row) => row.id === record.id)) throw new StorageError('DUPLICATE_ID', 'Record ID is already in use.');
  rows.push(structuredClone(record));
}

function remove<T extends { id: string }>(rows: T[], id: string) {
  const index = rows.findIndex((row) => row.id === id);
  if (index < 0) return false;
  rows.splice(index, 1);
  return true;
}

type Perform = <T>(operation: () => T) => Promise<T>;

function readOperations(data: Data, perform: Perform): ReadTx {
  function read<T>(params: unknown, lookup: () => T) {
    return perform(() => {
      assertStorageText(params);
      return structuredClone(lookup());
    });
  }
  const ownedProject = (ownerId: string, projectId: string) =>
    data.projects.find((project) => project.id === projectId && project.userId === ownerId);

  return {
    findUserById: (id) => read(id, () => data.users.find((user) => user.id === id)),
    findUserByEmail: (email) => read(email, () => data.users.find((user) => user.email === email)),
    findOwnedProject: (ownerId, id) => read([ownerId, id], () => ownedProject(ownerId, id)),
    findProjectByKey: (ownerId, key) => read([ownerId, key], () => data.projects.find((p) => p.userId === ownerId && p.key === key)),
    listOwnedProjects: (ownerId) => read(ownerId, () => data.projects.filter((p) => p.userId === ownerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))),
    findOwnedSprint: (ownerId, id) => read([ownerId, id], () => {
      const sprint = data.sprints.find((row) => row.id === id);
      const project = sprint && ownedProject(ownerId, sprint.projectId);
      return sprint && project ? { sprint, project } : undefined;
    }),
    findOwnedTodo: (ownerId, id) => read([ownerId, id], () => {
      const todo = data.todos.find((row) => row.id === id);
      const project = todo && ownedProject(ownerId, todo.projectId);
      return todo && project ? { todo, project } : undefined;
    }),
    findSprintInProject: (projectId, id) => read([projectId, id], () => data.sprints.find((s) => s.projectId === projectId && s.id === id)),
    findTodoInProject: (projectId, id) => read([projectId, id], () => data.todos.find((t) => t.projectId === projectId && t.id === id)),
    listProjectSprints: (projectId) => read(projectId, () => data.sprints.filter((s) => s.projectId === projectId)
      .sort((a, b) => sprintRank[a.status] - sprintRank[b.status] || (a.status === 'completed'
        ? (b.completedAt ?? '').localeCompare(a.completedAt ?? '') : a.createdAt.localeCompare(b.createdAt)))),
    findActiveSprint: (projectId) => read(projectId, () => data.sprints.find((s) => s.projectId === projectId && s.status === 'active')),
    listProjectTodos: (projectId, sprintId) => read([projectId, sprintId], () => data.todos.filter((t) =>
      t.projectId === projectId && (sprintId === undefined || t.sprintId === sprintId))),
    listOrderedTodos: (projectId, sprintId, options) => read([projectId, sprintId, options], () => data.todos.filter((t) =>
      t.projectId === projectId && t.sprintId === sprintId && t.id !== options?.exceptId &&
      (sprintId === null || options?.status === undefined || t.status === options.status))
      .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt))),
  };
}

function writeOperations(data: Data, scope: WriteScope, perform: Perform): Omit<WriteTx, keyof ReadTx> {
  function requireOwner(ownerId: string) {
    if (scope.kind !== 'owner' || scope.ownerId !== ownerId) {
      throw new StorageError('WRITE_SCOPE', 'This operation requires the owner write scope.');
    }
  }

  function requireProject(id: string) {
    if (scope.kind === 'registration' || scope.projectId !== id) {
      throw new StorageError('WRITE_SCOPE', 'This operation requires the matching project write scope.');
    }
    const project = data.projects.find((row) => row.id === id && row.userId === scope.ownerId);
    if (!project) throw new StorageError('WRITE_SCOPE', 'The write scope does not own this project.');
    return project;
  }

  function assertUniqueKey(ownerId: string, key: string, exceptId?: string) {
    if (data.projects.some((row) => row.userId === ownerId && row.key === key && row.id !== exceptId)) {
      throw new StorageError('DUPLICATE_PROJECT_KEY', 'Project key is already in use.');
    }
  }

  function assertActiveSprint(candidate: Pick<SprintRecord, 'id' | 'projectId' | 'status'>) {
    if (candidate.status === 'active' && data.sprints.some((s) =>
      s.projectId === candidate.projectId && s.status === 'active' && s.id !== candidate.id)) {
      throw new StorageError('ACTIVE_SPRINT_EXISTS', 'The project already has an active sprint.');
    }
  }

  function assertSprintAssignment(projectId: string, sprintId: string | null) {
    if (sprintId !== null && !data.sprints.some((s) => s.id === sprintId && s.projectId === projectId)) {
      throw new StorageError('INVALID_RELATION', 'The todo sprint must belong to the same project.');
    }
  }

  return {
    insertUser: (user) => perform(() => {
      assertStorageText(user);
      if (scope.kind !== 'registration' || scope.email !== user.email) {
        throw new StorageError('WRITE_SCOPE', 'This operation requires the matching registration scope.');
      }
      if (data.users.some((row) => row.email === user.email)) {
        throw new StorageError('DUPLICATE_EMAIL', 'Email is already in use.');
      }
      insert(data.users, user);
    }),
    insertProject: (project) => perform(() => {
      assertStorageText(project);
      requireOwner(project.userId);
      if (!data.users.some((user) => user.id === project.userId)) {
        throw new StorageError('INVALID_RELATION', 'Project owner does not exist.');
      }
      assertUniqueKey(project.userId, project.key);
      insert(data.projects, project);
    }),
    updateProject: (id, changes) => perform(() => {
      assertStorageText([id, changes]);
      const project = data.projects.find((row) => row.id === id);
      if (!project) return false;
      requireProject(id);
      if (changes.key !== undefined) {
        requireOwner(project.userId);
        assertUniqueKey(project.userId, changes.key, id);
      }
      applyPatch<ProjectRecord, typeof projectFields[number]>(project, changes, projectFields);
      return true;
    }),
    deleteProject: (id) => perform(() => {
      assertStorageText(id);
      const project = data.projects.find((row) => row.id === id);
      if (!project) return false;
      requireProject(id);
      requireOwner(project.userId);
      data.todos = data.todos.filter((t) => t.projectId !== id);
      data.sprints = data.sprints.filter((s) => s.projectId !== id);
      return remove(data.projects, id);
    }),
    insertSprint: (sprint) => perform(() => {
      assertStorageText(sprint);
      requireProject(sprint.projectId);
      assertActiveSprint(sprint);
      insert(data.sprints, sprint);
    }),
    updateSprint: (id, changes) => perform(() => {
      assertStorageText([id, changes]);
      const sprint = data.sprints.find((row) => row.id === id);
      if (!sprint) return false;
      requireProject(sprint.projectId);
      if (changes.status !== undefined) assertActiveSprint({ ...sprint, status: changes.status });
      applyPatch<SprintRecord, typeof sprintFields[number]>(sprint, changes, sprintFields);
      return true;
    }),
    deleteSprint: (id) => perform(() => {
      assertStorageText(id);
      const sprint = data.sprints.find((row) => row.id === id);
      if (!sprint) return false;
      requireProject(sprint.projectId);
      if (data.todos.some((todo) => todo.sprintId === id)) {
        throw new StorageError('INVALID_RELATION', 'Move the sprint todos before deleting the sprint.');
      }
      return remove(data.sprints, id);
    }),
    insertTodo: (todo) => perform(() => {
      assertStorageText(todo);
      requireProject(todo.projectId);
      assertSprintAssignment(todo.projectId, todo.sprintId);
      insert(data.todos, todo);
    }),
    updateTodo: (id, changes) => perform(() => {
      assertStorageText([id, changes]);
      const todo = data.todos.find((row) => row.id === id);
      if (!todo) return false;
      requireProject(todo.projectId);
      if (changes.sprintId !== undefined) assertSprintAssignment(todo.projectId, changes.sprintId);
      applyPatch<TodoRecord, typeof todoFields[number]>(todo, changes, todoFields);
      return true;
    }),
    deleteTodo: (id) => perform(() => {
      assertStorageText(id);
      const todo = data.todos.find((row) => row.id === id);
      if (!todo) return false;
      requireProject(todo.projectId);
      return remove(data.todos, id);
    }),
    setTodoOrders: (changes) => perform(() => {
      assertStorageText(changes);
      const orders = new Map(changes.map(({ id, order }) => [id, order]));
      if (orders.size !== changes.length || changes.some(({ order }) => !Number.isSafeInteger(order) || order < 0)) {
        throw new StorageError('INVALID_ORDER', 'Each todo must have one valid order.');
      }
      const rows = data.todos.filter((todo) => orders.has(todo.id));
      if (rows.length !== orders.size) throw new StorageError('INVALID_RELATION', 'Order batch contains an unknown todo.');
      for (const todo of rows) {
        requireProject(todo.projectId);
        todo.order = orders.get(todo.id) ?? todo.order;
      }
    }),
  };
}

export function readJsonTransaction<T>(data: Data, run: (tx: ReadTx) => Promise<T>): Promise<T> {
  return runTransaction((perform) => run(readOperations(data, perform)));
}

export function writeJsonTransaction<T>(data: Data, scope: WriteScope, run: (tx: WriteTx) => Promise<T>): Promise<T> {
  return runTransaction((perform) => run({ ...readOperations(data, perform), ...writeOperations(data, scope, perform) }));
}

async function runTransaction<T>(run: (perform: Perform) => Promise<T>): Promise<T> {
  let active = true;
  let failure: { error: unknown } | undefined;
  const perform: Perform = <Result>(operation: () => Result): Promise<Result> => {
    try {
      if (!active) throw new StorageError('TRANSACTION_ENDED', 'The transaction has ended.');
      if (failure) throw failure.error;
      const value = operation();
      return new Promise<Result>((resolve) => resolve(value));
    } catch (error) {
      if (active) failure ??= { error };
      const result = Promise.reject<Result>(error);
      // Also observe errors from accidentally unawaited operations. A failed
      // operation still aborts the callback's transaction below.
      void result.catch(() => {});
      return result;
    }
  };

  try {
    const result = await run(perform);
    if (failure) throw failure.error;
    return result;
  } finally {
    active = false;
  }
}
