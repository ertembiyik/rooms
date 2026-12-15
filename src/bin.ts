#!/usr/bin/env bun
import { run } from "./cli.ts";

// oxlint-disable-next-line unicorn/prefer-top-level-await -- the compiled binary ships bytecode, which cannot hold one
void run(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
