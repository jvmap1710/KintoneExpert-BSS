/** Shared CLI argument checks that name the actual flag and say how to fix it. */

export const AUTHORIZATION_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,80}\.json$/u;

function suggest(name, known) {
  const close = known.find((candidate) => candidate.startsWith(name) || name.startsWith(candidate));
  return close ? ` Did you mean --${close}?` : "";
}

/**
 * Reject unknown flags, flags without a value and stray positional arguments.
 * `valued` flags take one value; `boolean` flags take none.
 */
export function assertKnownFlags(argv, { valued, boolean = [], usage = "" }) {
  const known = [...valued, ...boolean];
  const tokens = argv.slice(2);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith("--")) {
      throw new Error(
        `Unexpected argument "${token.slice(0, 60)}". Every value must follow its flag, for example --name <file>.json.${usage ? ` ${usage}` : ""}`,
      );
    }
    const equals = token.indexOf("=");
    const name = token.slice(2, equals === -1 ? undefined : equals);
    if (!known.includes(name)) {
      throw new Error(
        `Unknown flag --${name.slice(0, 60)}.${suggest(name, known)} Allowed flags: ${known.map((flag) => `--${flag}`).join(", ")}.`,
      );
    }
    if (boolean.includes(name)) {
      if (equals !== -1) throw new Error(`--${name} is a switch and takes no value; pass it alone.`);
      continue;
    }
    if (equals !== -1) {
      if (equals === token.length - 1) throw new Error(`--${name} needs a value after "=".`);
      continue;
    }
    const next = tokens[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`--${name} needs a value (for example --${name} <value>).`);
    }
    index += 1;
  }
}

/** --name is the output file name under private/authorization/: must be a safe .json filename. */
export function assertAuthorizationFileName(name) {
  if (!AUTHORIZATION_FILE_PATTERN.test(name ?? "") || name.includes("..")) {
    throw new Error(
      `--name must be a JSON file name ending in .json (lowercase letters, digits, dot, dash, underscore; no folders), for example --name r7d-process-1793.json. Got "${String(name).slice(0, 90)}".`,
    );
  }
}

/** Collect every value of a repeatable flag; each value may also be comma-separated. */
export function argumentList(argv, name) {
  const values = [];
  const tokens = argv.slice(2);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === `--${name}`) values.push(tokens[(index += 1)] ?? "");
    else if (token.startsWith(`--${name}=`)) values.push(token.slice(name.length + 3));
  }
  return values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}
