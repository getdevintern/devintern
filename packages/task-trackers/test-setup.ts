/**
 * Test preload: Linear config reads OAuth credentials from the workspace, so
 * point it at an empty one instead of the developer's `~/.devintern`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workspaceDir = mkdtempSync(join(tmpdir(), "task-trackers-workspace-"));
process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
process.on("exit", () => rmSync(workspaceDir, { recursive: true, force: true }));
