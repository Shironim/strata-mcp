import { describe, expect, it } from 'bun:test';
import { parsePnpmWorkspaceYaml } from '../src/engine/workspace-packages';

describe('parsePnpmWorkspaceYaml', () => {
  it('parses block sequences with inline comments, quotes, trailing slashes, and exclusions', () => {
    const yaml = `
# root workspace config
packages: # workspace globs
  - 'apps/*' # frontend apps
  - "packages/*" # shared libs
  - tools/cli/
  - '!apps/ignored'
catalog:
  vitest: ^2.0.0
`;
    expect(parsePnpmWorkspaceYaml(yaml)).toEqual(['apps/*', 'packages/*', 'tools/cli']);
  });

  it('parses single-line and multi-line inline array syntax', () => {
    expect(
      parsePnpmWorkspaceYaml(`packages: ['apps/*', "packages/*", '!packages/legacy'] # inline`)
    ).toEqual(['apps/*', 'packages/*']);

    expect(
      parsePnpmWorkspaceYaml(`
packages: [
  'apps/*', # first
  "libs/core/",
  '!apps/skip',
]
`)
    ).toEqual(['apps/*', 'libs/core']);
  });
});
