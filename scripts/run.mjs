#!/usr/bin/env node
/**
 * Version-checking launcher.
 *
 * The CLIs are TypeScript, run through Node's native type stripping, which is
 * unflagged from 23.6 and backported to 22.18. On an older Node the .ts entry
 * point fails to parse at all, with `ERR_UNKNOWN_FILE_EXTENSION: Unknown file
 * extension ".ts"` -- an error that says nothing about the actual cause. This
 * file is plain .mjs so it loads on any Node, checks the version, and reports
 * the real problem before handing off.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const REQUIRED = [22, 18, 0];

/** Lexicographic compare: stops at the first component that differs. */
function satisfies(version, minimum) {
  for (let index = 0; index < minimum.length; index += 1) {
    const part = version[index] ?? 0;
    const required = minimum[index] ?? 0;
    if (part > required) return true;
    if (part < required) return false;
  }
  return true;
}

const current = process.versions.node.split(".").map(Number);

if (!satisfies(current, REQUIRED)) {
  const required = REQUIRED.join(".");
  process.stderr.write(
    `fhir-load needs Node >= ${required}, but this is ${process.versions.node}.\n\n` +
      `The CLIs are TypeScript run through Node's native type stripping, which\n` +
      `older versions do not have. This repo pins a known-good version:\n\n` +
      `  nvm use            # reads .nvmrc\n\n` +
      `No transpiler is required on a supported version.\n`,
  );
  process.exit(1);
}

const target = process.argv[2];
if (target === undefined) {
  process.stderr.write("usage: node scripts/run.mjs <entry.ts> [args...]\n");
  process.exit(2);
}

// Drop the launcher's own argument so the CLI sees a normal argv.
process.argv.splice(1, 2, resolve(target));
await import(pathToFileURL(resolve(target)).href);
