import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, extname, relative, resolve, sep } from "node:path";
import { SchemaSutureError } from "../errors.js";

const DEFAULT_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  "out",
  ".turbo",
  ".cache"
]);

const SCANNABLE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);

const GENERATED_SUFFIXES = [
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".generated.ts",
  ".generated.tsx",
  ".gen.ts",
  ".gen.tsx",
  ".pb.ts",
  ".min.ts"
];

export interface WalkOptions {
  maxFiles: number;
  maxFileSizeBytes: number;
  maxScanMs: number;
  ignorePaths: string[];
}

export interface WalkResult {
  rootRealPath: string;
  files: Array<{ absolutePath: string; relativePath: string; device: number; inode: number }>;
  filesSkipped: number;
  skipReasons: Record<string, number>;
  truncated: boolean;
  truncationReason?: string | undefined;
}

function incrementReason(reasons: Record<string, number>, key: string): void {
  reasons[key] = (reasons[key] ?? 0) + 1;
}

function isInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  if (candidateRealPath === rootRealPath) {
    return true;
  }
  const prefix = rootRealPath.endsWith(sep) ? rootRealPath : `${rootRealPath}${sep}`;
  return candidateRealPath.startsWith(prefix);
}

function normalizePosixRel(relPath: string): string {
  return relPath.split(sep).join("/");
}

function matchesIgnorePath(relPosix: string, ignorePaths: string[]): boolean {
  for (const rawPattern of ignorePaths) {
    const cleaned = rawPattern.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleaned) {
      continue;
    }
    if (relPosix === cleaned || relPosix.startsWith(`${cleaned}/`)) {
      return true;
    }
    const segments = relPosix.split("/");
    if (!cleaned.includes("/") && segments.includes(cleaned)) {
      return true;
    }
  }
  return false;
}

function isGeneratedFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return GENERATED_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function walkConsumerDirectory(consumerDir: string, options: WalkOptions): WalkResult {
  const resolved = resolve(consumerDir);
  let rootRealPath: string;
  try {
    const stat = lstatSync(resolved);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) {
      throw new SchemaSutureError(
        "CONSUMER_NOT_DIR",
        `Consumer path is not a directory: "${consumerDir}".`
      );
    }
    rootRealPath = realpathSync(resolved);
    if (!lstatSync(rootRealPath).isDirectory()) {
      throw new SchemaSutureError(
        "CONSUMER_NOT_DIR",
        `Consumer path is not a directory: "${consumerDir}".`
      );
    }
  } catch (error) {
    if (error instanceof SchemaSutureError) {
      throw error;
    }
    throw new SchemaSutureError(
      "CONSUMER_NOT_FOUND",
      `Consumer directory not found or unreadable: "${consumerDir}".`
    );
  }

  const startTime = Date.now();
  const files: Array<{ absolutePath: string; relativePath: string; device: number; inode: number }> = [];
  const skipReasons: Record<string, number> = {};
  const visitedFiles = new Set<string>();
  const visitedDirs = new Set<string>([rootRealPath]);
  let filesSkipped = 0;
  let truncated = false;
  let truncationReason: string | undefined;

  const stack: string[] = [rootRealPath];

  while (stack.length > 0) {
    if (Date.now() - startTime > options.maxScanMs) {
      truncated = true;
      truncationReason = `Scan time limit (${options.maxScanMs} ms) exceeded.`;
      break;
    }

    const currentDir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      filesSkipped += 1;
      incrementReason(skipReasons, "unreadable-dir");
      continue;
    }

    // Sort deterministically (reverse before push so stack pops in ascending order).
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const subDirs: string[] = [];

    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name);
      const relPosix = normalizePosixRel(relative(rootRealPath, fullPath));

      if (matchesIgnorePath(relPosix, options.ignorePaths)) {
        filesSkipped += 1;
        incrementReason(skipReasons, "ignored-by-config");
        continue;
      }

      let lstat;
      try {
        lstat = lstatSync(fullPath);
      } catch {
        filesSkipped += 1;
        incrementReason(skipReasons, "unreadable-entry");
        continue;
      }

      let targetPath = fullPath;
      let targetIsDir = lstat.isDirectory();
      let targetIsFile = lstat.isFile();
      let targetStat = lstat;

      if (lstat.isSymbolicLink()) {
        let resolvedLink: string;
        try {
          resolvedLink = realpathSync(fullPath);
        } catch {
          filesSkipped += 1;
          incrementReason(skipReasons, "broken-symlink");
          continue;
        }
        if (!isInsideRoot(rootRealPath, resolvedLink)) {
          filesSkipped += 1;
          incrementReason(skipReasons, "symlink-outside-root");
          continue;
        }
        targetPath = resolvedLink;
        const canonical = normalizePosixRel(relative(rootRealPath, resolvedLink));
        const skipped = canonical.split("/").find(segment => DEFAULT_SKIP_DIRS.has(segment));
        if (skipped || matchesIgnorePath(canonical, options.ignorePaths) || isGeneratedFile(basename(canonical))) {
          filesSkipped++;
          incrementReason(skipReasons, "symlink-to-skipped-target");
          continue;
        }
        let linkStat;
        try {
          linkStat = lstatSync(resolvedLink);
        } catch {
          filesSkipped++;
          incrementReason(skipReasons, "broken-symlink");
          continue;
        }
        if (linkStat.isFile() && !SCANNABLE_EXTENSIONS.has(extname(canonical).toLowerCase())) {
          filesSkipped++;
          incrementReason(skipReasons, "symlink-to-skipped-target");
          continue;
        }
        targetIsDir = linkStat.isDirectory();
        targetIsFile = linkStat.isFile();
        targetStat = linkStat;
      }

      if (targetIsDir) {
        if (DEFAULT_SKIP_DIRS.has(entry.name)) {
          filesSkipped += 1;
          incrementReason(skipReasons, `skipped-dir:${entry.name}`);
          continue;
        }
        if (!visitedDirs.has(targetPath)) {
          visitedDirs.add(targetPath);
          subDirs.push(targetPath);
        }
        continue;
      }

      if (!targetIsFile) {
        continue;
      }

      if (isGeneratedFile(entry.name)) {
        filesSkipped += 1;
        incrementReason(skipReasons, "generated-file");
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      if (!SCANNABLE_EXTENSIONS.has(ext)) {
        continue;
      }

      if (targetStat.size > options.maxFileSizeBytes) {
        filesSkipped += 1;
        incrementReason(skipReasons, "file-too-large");
        continue;
      }

      // Keep the first eligible path in traversal order, even at the file limit.
      const identity = `${targetStat.dev}:${targetStat.ino}`;
      if (visitedFiles.has(identity)) {
        filesSkipped += 1;
        incrementReason(skipReasons, "duplicate-file");
        continue;
      }

      if (files.length >= options.maxFiles) {
        truncated = true;
        truncationReason = `Maximum file limit (${options.maxFiles}) reached.`;
        break;
      }

      visitedFiles.add(identity);
      files.push({
        absolutePath: targetPath,
        device: targetStat.dev,
        inode: targetStat.ino,
        relativePath: relPosix
      });
    }

    if (truncated) {
      break;
    }

    for (let i = subDirs.length - 1; i >= 0; i--) {
      stack.push(subDirs[i]!);
    }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return {
    rootRealPath,
    files,
    filesSkipped,
    skipReasons,
    truncated,
    truncationReason
  };
}
