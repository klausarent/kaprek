// Pure argv parser for the kaprek CLI. No I/O, no process.exit — bin/cli.mjs
// owns all side effects and decides how to react to what this returns/throws.
import path from 'node:path';
import { claudeConfigDir } from '../lib/claude-home.mjs';

const DEFAULT_PORT = 4900;

function defaultDir() {
  return path.join(claudeConfigDir(), 'projects');
}

/**
 * Parses CLI flags into { port, dir, redact, open, lan, help, version }.
 * Throws an Error (with a caller-facing message) on invalid input.
 */
export function parseArgs(argv) {
  const result = {
    port: DEFAULT_PORT,
    dir: defaultDir(),
    redact: true,
    open: true,
    lan: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--port': {
        const raw = argv[i + 1];
        i += 1;
        const port = Number(raw);
        if (raw === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid --port value: ${raw} (must be an integer between 1 and 65535)`);
        }
        result.port = port;
        break;
      }
      case '--dir': {
        const raw = argv[i + 1];
        // A missing, empty, whitespace-only or flag-shaped value means the
        // path argument was swallowed by another flag: fail with the same
        // message instead of silently using the default directory. `--` at
        // the start of a real path is rare, and `./--example` stays valid.
        if (raw === undefined || raw.trim() === '' || raw.startsWith('--')) {
          throw new Error('--dir requires a path argument');
        }
        result.dir = raw;
        i += 1;
        break;
      }
      case '--no-redact':
        result.redact = false;
        break;
      case '--no-open':
        result.open = false;
        break;
      // Off unless asked for, and asked for on the command line rather than
      // in a settings file: opening a port to the network is not something
      // that should be possible to turn on once and forget.
      case '--lan':
        result.lan = true;
        break;
      case '--help':
      case '-h':
        result.help = true;
        break;
      case '--version':
      case '-v':
        result.version = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return result;
}
