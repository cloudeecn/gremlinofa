/**
 * Settings umbrellas shared by several tools. ProjectSettings renders a group,
 * with every member inside it, where its first member appears in `allTools`
 * (`./index.ts`).
 */

import type { ToolGroupInfo } from '../../protocol/types';

export const FILESYSTEM_TOOL_GROUP: ToolGroupInfo = {
  id: 'filesystem',
  displayName: 'Filesystem',
  displaySubtitle: "Read, write and search the project's files",
  primaryTool: 'filesystem',
};
