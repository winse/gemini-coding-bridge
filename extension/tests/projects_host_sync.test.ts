import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureProjectsHostSync,
  LocalProjectRecord,
  noteHostProjectsSynced,
  saveStoredProjects,
  selectExplicitProjects,
} from '../src/storage/projects';

const explicit = (id: string, folders: string[]): LocalProjectRecord => ({
  projectId: id,
  name: id,
  primaryWorkspaceId: folders[0]!,
  folderWorkspaceIds: folders,
  createdAtMs: 1,
  updatedAtMs: 1,
});
const auto = (wid: string): LocalProjectRecord => ({
  projectId: `ws:${wid}`,
  name: wid,
  primaryWorkspaceId: wid,
  folderWorkspaceIds: [wid],
  autoFromWorkspace: true,
  createdAtMs: 1,
  updatedAtMs: 1,
});

describe('cross-browser project sync (host mirror)', () => {
  beforeEach(() => configureProjectsHostSync(null));

  it('selectExplicitProjects drops auto 1:1 wrappers', () => {
    const out = selectExplicitProjects([auto('a'), explicit('foundry', ['a', 'b'])]);
    expect(out.map((p) => p.projectId)).toEqual(['foundry']);
  });

  it('pushes only explicit projects to the host on save', async () => {
    const push = vi.fn(async () => {});
    configureProjectsHostSync(push);
    await saveStoredProjects([auto('a'), explicit('foundry', ['a', 'b'])]);
    expect(push).toHaveBeenCalledTimes(1);
    const arg = (push.mock.calls[0] as unknown as [LocalProjectRecord[]])[0];
    expect(arg.map((p) => p.projectId)).toEqual(['foundry']);
  });

  it('does not create an empty host file from an unknown baseline', async () => {
    const push = vi.fn(async () => {});
    configureProjectsHostSync(push);
    await saveStoredProjects([auto('a'), auto('b')]);
    expect(push).not.toHaveBeenCalled();
  });

  it('propagates deleting the last explicit project once baseline is known', async () => {
    const push = vi.fn(async () => {});
    configureProjectsHostSync(push);
    noteHostProjectsSynced([explicit('foundry', ['a', 'b'])]);
    await saveStoredProjects([auto('a'), auto('b')]);
    expect(push).toHaveBeenCalledWith([]);
  });

  it('skips push when unchanged and when skipHost is set; survives push failure', async () => {
    const push = vi.fn(async () => {});
    configureProjectsHostSync(push);
    const proj = explicit('foundry', ['a', 'b']);
    noteHostProjectsSynced([proj]);
    await saveStoredProjects([proj, auto('c')]);
    await saveStoredProjects([explicit('other', ['c'])], { skipHost: true });
    expect(push).not.toHaveBeenCalled();

    configureProjectsHostSync(async () => {
      throw new Error('Unknown RPC method');
    });
    await expect(saveStoredProjects([proj])).resolves.toHaveLength(1);
  });
});
