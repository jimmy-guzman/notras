// Turns the built positions in a stack from the log into source positions.
// Reads the stack on stdin and needs a build of the same version with source
// maps: pnpm build:web --sourcemap hidden

import { readdirSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const assets = path.join(root, "dist/assets");
const built = readdirSync(assets).filter((file) => file.endsWith(".js.map"));
const maps = new Map();

// A release names each file after its contents, and the reader inside differs
// with the platform that built it. The code is the same size on every
// platform, so a frame belongs to this build's file of the same name before
// the hash.
function mapFor(file) {
  const name = file.replace(/-[\w-]{8}\.js$/u, "");

  const matches = built.filter((map) =>
    new RegExp(`^${RegExp.escape(name)}-[\\w-]{8}\\.js\\.map$`, "u").test(map)
  );

  if (matches.length !== 1) {
    throw new Error(
      `${file} matches ${matches.length} source maps in dist/assets. Build this version first: pnpm build:web --sourcemap hidden`
    );
  }

  const [match] = matches;

  if (!maps.has(match)) {
    maps.set(
      match,
      new SourceMap(JSON.parse(readFileSync(path.join(assets, match), "utf-8")))
    );
  }

  return maps.get(match);
}

const stack = readFileSync(0, "utf-8");

process.stdout.write(
  stack.replaceAll(
    /[a-z]+:\/\/[^\s/]+\/assets\/(?<file>[\w.-]+\.js):(?<line>\d+):(?<column>\d+)/gu,
    (frame, ...rest) => {
      const { column, file, line } = rest.at(-1);
      const origin = mapFor(file).findOrigin(Number(line), Number(column));

      if (origin.fileName === undefined) {
        return frame;
      }

      const source = path.relative(root, path.resolve(assets, origin.fileName));

      return `${source}:${origin.lineNumber}:${origin.columnNumber}`;
    }
  )
);
