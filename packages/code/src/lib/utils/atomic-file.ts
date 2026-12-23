import { chmodSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";

/**
 * Write `content` to `path` via a sibling temp file and rename (atomic on POSIX).
 *
 * The rename replaces the inode, so without an explicit `mode` the existing
 * file's permission bits are carried over (a 0600 workspace.toml holding
 * `[repos.env]` secrets must stay 0600). The mode is applied with `chmod`
 * because `writeFileSync`'s `mode` is masked by the umask.
 */
export function writeFileAtomic(path: string, content: string, mode?: number): void {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  let targetMode = mode;
  if (targetMode === undefined) {
    try {
      targetMode = statSync(path).mode & 0o777;
    } catch {
      // New file: the umask default applies.
    }
  }
  try {
    writeFileSync(temp, content, targetMode === undefined ? undefined : { mode: targetMode });
    if (targetMode !== undefined) chmodSync(temp, targetMode);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Temp file was never created or is already gone.
    }
    throw error;
  }
}
